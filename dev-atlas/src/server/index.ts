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
import type {
  CodeBrowseMode,
  DevAtlasTab,
  GraphPayload,
  OpenWorkspaceResult,
  WorkspaceGroup,
} from '../shared/protocol.js';
import { EngineService } from './engine-service.js';
import {
  FlowStore,
  filterFlowsByQuery,
  filterJourneysByQuery,
  isOutlineFlow,
  summarizeFlowStats,
  summarizeJourneyStats,
  toCompactFlow,
  toCompactJourney,
} from './flow-store.js';
import {
  copyEntryPath,
  copyEntryPathForGroup,
  listDir,
  listDirForGroup,
  mutateFs,
  mutateFsForGroup,
  readFileSafe,
  readFileForGroup,
  revealFile,
  revealFileForGroup,
  resolveRootDir,
  resolveSafePath,
  saveExportedAsset,
  saveExportedAssetForGroup,
  searchFiles,
  searchFilesForGroup,
  statFileSafe,
  statFileForGroup,
  writeFileSafe,
  writeFileForGroup,
} from './fs-service.js';
import { readCodeSnippet, readCodeSnippetInGroup } from './snippet-service.js';
import {
  DEFAULT_SHARED_DIR,
  migrateLegacySharedData,
  resolveSharedDir,
} from './shared-storage.js';
import { StateStore } from './state-store.js';
import {
  buildGroupRef,
  isGroupRef,
  pickNativeFolders,
  type ResolvedGroupMember,
  resolveGroupMembers,
  resolveMemberAbsFile,
} from './workspace-resolver.js';

const APP_URI = 'ui://dev-atlas/app.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';

/** 提前捕获原始 stdout.write，避免 GitNexus 并发查询期间 silenceStdout 吞掉 MCP JSON-RPC 响应 */
const realStdoutWrite = process.stdout.write.bind(process.stdout);

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

/** 从候选列表中挑选第一个真实存在且不属于插件自身目录的根目录（支持 group:<id> 组合） */
async function pickFallbackRoot(store: StateStore, candidates: string[]): Promise<string> {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (isGroupRef(candidate)) {
      const grp = await store.getGroup(candidate);
      if (grp) return buildGroupRef(grp.id);
      continue;
    }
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
 * 3. 叠加生命周期钩子写入的最近与已知工作区；
 * 4. 自动剔除插件自身安装目录。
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

/** 为模型入参或入口点击规范化 rootPath（支持组合项目 group:<id> 与名称匹配）、活跃工作区与可选 filePath */
async function resolveOpenTarget(
  server: Server,
  store: StateStore,
  rawRoot?: string,
  rawFile?: string,
  conversationId = '',
): Promise<{
  rootPath: string;
  filePath?: string;
  activeWorkspaces: string[];
  activeGroup?: WorkspaceGroup;
}> {
  const [state, activeWorkspaces] = await Promise.all([
    store.load(),
    discoverActiveWorkspaces(server, store, conversationId),
  ]);

  let targetRoot = rawRoot?.trim() || '';
  let targetFile = rawFile?.trim() || '';

  // 1. 优先检查传入的 root 是否指向已保存的组合项目（group:<id> 或组名称）
  if (targetRoot) {
    const matchedGroup = await store.findGroupByRefOrName(targetRoot);
    if (matchedGroup) {
      const groupRef = buildGroupRef(matchedGroup.id);
      if (!targetFile) {
        return { rootPath: groupRef, activeWorkspaces, activeGroup: matchedGroup };
      }
      const members = await resolveGroupMembers(matchedGroup);
      const fileHit = await resolveMemberAbsFile(members, targetFile);
      return {
        rootPath: groupRef,
        filePath: fileHit ? fileHit.relPath : targetFile.replace(/\\/g, '/').replace(/^\/+/, ''),
        activeWorkspaces,
        activeGroup: matchedGroup,
      };
    }
  }

  if (!targetRoot && targetFile && path.isAbsolute(targetFile)) {
    const absFile = path.resolve(targetFile);
    const knownRoots = [...activeWorkspaces, state.lastRoot, ...state.recentRoots].filter(
      (r) => Boolean(r) && !isGroupRef(r),
    );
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

  if (isGroupRef(rootPath)) {
    const activeGroup = (await store.getGroup(rootPath)) ?? undefined;
    if (!targetFile || !activeGroup) {
      return { rootPath, activeWorkspaces, activeGroup };
    }
    const members = await resolveGroupMembers(activeGroup);
    const fileHit = await resolveMemberAbsFile(members, targetFile);
    return {
      rootPath,
      filePath: fileHit ? fileHit.relPath : targetFile.replace(/\\/g, '/').replace(/^\/+/, ''),
      activeWorkspaces,
      activeGroup,
    };
  }

  if (!targetFile) {
    return { rootPath, activeWorkspaces };
  }

  const maybeRel = path.isAbsolute(targetFile)
    ? path.relative(rootPath, path.resolve(targetFile))
    : targetFile;
  const safe = await resolveSafePath(rootPath, maybeRel);
  return { rootPath: safe.realRoot, filePath: safe.relPath || undefined, activeWorkspaces };
}

/** 辅助解析组合项目成员列表（非组合项目返回 null） */
async function resolveGroupMembersIfNeeded(
  store: StateStore,
  rootPath: string,
): Promise<ResolvedGroupMember[] | null> {
  if (!isGroupRef(rootPath)) return null;
  const group = await store.getGroup(rootPath);
  if (!group) {
    throw new Error(`组合项目不存在：${rootPath}`);
  }
  return resolveGroupMembers(group);
}

// ============================================================================
// Zod 工具入参校验定义
// ============================================================================

const OpenSchema = z.object({
  rootPath: z.string().optional(),
  filePath: z.string().optional(),
  tab: z.enum(['editor', 'code', 'feature', 'business']).optional(),
  mode: z.enum(['files', 'processes', 'routes', 'symbols']).optional(),
  target: z.string().optional(),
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
const CopyPathSchema = ReadFileSchema.extend({ format: z.enum(['relative', 'absolute']) });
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

// 代码与业务路线图谱入参
const RepoPathOptionalSchema = z.object({ repoPath: z.string().optional() });
const ProjectOverviewSchema = z.object({
  repoPath: z.string().optional(),
  moduleFilter: z.string().optional(),
  includeRouteDetails: z.boolean().optional(),
});
const RepoPathRequiredSchema = z.object({ repoPath: z.string().min(1) });
const CatalogSchema = RepoPathRequiredSchema.extend({ routesOnly: z.boolean().optional() });
const ScanProjectSchema = z.object({
  repoPath: z.string().min(1),
  force: z.boolean().optional().default(false),
});
const JobIdSchema = z.object({ jobId: z.string().min(1) });
const DeleteProjectSchema = z.object({
  repoPath: z.string().min(1),
  mode: z.enum(['index_only', 'all']),
});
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
const SaveGroupSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
  folders: z
    .array(
      z.object({
        path: z.string().min(1),
        alias: z.string().optional(),
      }),
    )
    .min(1),
});
const DeleteGroupSchema = z.object({
  groupId: z.string().min(1),
  deleteFlows: z.boolean().optional().default(false),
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

const BusinessCodeRefSchema = z.object({
  symbolUid: z.string().optional(),
  symbolName: z.string().min(1),
  filePath: z.string().min(1),
  line: z.number().int().positive().optional(),
  role: z.string().optional(),
});
const BusinessDataSourceSchema = z.object({
  source: z.string().min(1),
  fields: z.array(z.string()).optional(),
  filter: z.string().optional(),
});
const BusinessStepSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().min(1),
  lane: z.string().optional(),
  condition: z.string().optional(),
  isErrorPath: z.boolean().optional(),
  collapsedNoise: z.array(z.string()).optional(),
  dataSources: z.array(BusinessDataSourceSchema).optional(),
  inputs: z.array(z.string()).optional(),
  outputs: z.array(z.string()).optional(),
  formula: z.string().optional(),
  rules: z.array(z.string()).optional(),
  uiEffect: z.string().optional(),
  confidence: z.enum(['verified', 'inferred', 'unconfirmed']).optional(),
  evidenceNote: z.string().optional(),
  codeRefs: z.array(BusinessCodeRefSchema).default([]),
});
const ListBusinessFlowsSchema = z.object({
  repoPath: z.string().optional(),
  query: z.string().optional(),
  domain: z.string().optional(),
  detailLevel: z.enum(['outline', 'detailed']).optional(),
  compact: z.boolean().optional().default(false),
});
/** 校验单条或批量（1~5 条）业务 ID 入参，避免漏传或超限 */
function validateSingleOrBatchIds(
  singleId: string | undefined,
  batchIds: string[] | undefined,
  singleKey: string,
  batchKey: string,
  label: string,
  ctx: z.RefinementCtx,
) {
  if (!singleId && !batchIds) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [singleKey],
      message: `请提供 ${singleKey}（单条）或 ${batchKey}（1~5 条${label} ID）`,
    });
    return;
  }
  const merged = new Set<string>([...(singleId ? [singleId] : []), ...(batchIds ?? [])]);
  if (merged.size > 5) {
    ctx.addIssue({
      code: z.ZodIssueCode.too_big,
      maximum: 5,
      type: 'array',
      inclusive: true,
      path: [batchKey],
      message: `单次最多精准读取 5 条${label}（当前去重后 ${merged.size} 条）`,
    });
  }
}
/** 合并单条 ID 与批量 ID 数组为统一的有序 ID 列表 */
function collectRequestedIds(singleId?: string, batchIds?: string[]): string[] {
  return [...(singleId ? [singleId] : []), ...(batchIds ?? [])];
}
/** 单条或批量（最多 5 条）精准读取功能路线的入参校验 */
const GetBusinessFlowSchema = z
  .object({
    repoPath: z.string().optional(),
    flowId: z.string().trim().min(1, 'flowId 不能为空').optional(),
    flowIds: z
      .array(z.string().trim().min(1, 'flowIds 中的 ID 不能为空'))
      .min(1, 'flowIds 至少需要 1 条 ID')
      .max(5, 'flowIds 单次最多精准读取 5 条功能路线')
      .optional(),
  })
  .superRefine((val, ctx) => {
    validateSingleOrBatchIds(val.flowId, val.flowIds, 'flowId', 'flowIds', '功能路线', ctx);
  });
/** 批量确认业务路线无变更并仅刷新源码指纹的入参校验 */
const AckBusinessFlowsSchema = z.object({
  repoPath: z.string().optional(),
  flowIds: z.array(z.string().min(1)).min(1),
});
const BusinessEdgeSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  label: z.string().optional(),
  kind: z.enum(['normal', 'branch', 'error', 'async']).optional(),
});
const SaveBusinessFlowBaseSchema = z.object({
  id: z.string().optional(),
  repoPath: z.string().optional(),
  title: z.string().min(1),
  description: z.string().min(1),
  tags: z.array(z.string()).optional(),
  domainPath: z.array(z.string()).optional(),
  actor: z.string().optional(),
  triggerKind: z.enum(['ui_action', 'api', 'cron', 'event', 'webhook', 'manual']).optional(),
  entryLabel: z.string().optional(),
  sourceKind: z.enum(['process', 'route', 'symbol', 'manual']).default('manual'),
  sourceRef: z.string().min(1),
  detailLevel: z.enum(['outline', 'detailed']).optional(),
  entryRefs: z.array(BusinessCodeRefSchema).optional(),
  steps: z.array(BusinessStepSchema).default([]),
  edges: z.array(BusinessEdgeSchema).optional(),
});
/** 深挖状态（默认或显式 detailed）至少包含 1 个源码步骤，防止空骨架冒充已深挖 */
const validateDetailedFlowSteps = (
  val: { detailLevel?: 'outline' | 'detailed'; steps: unknown[] },
  ctx: z.RefinementCtx,
) => {
  if (val.detailLevel !== 'outline' && val.steps.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.too_small,
      minimum: 1,
      type: 'array',
      inclusive: true,
      path: ['steps'],
      message: '深挖（detailed）业务路线至少需要 1 个步骤；批量登记骨架请使用 atlas_save_business_outlines',
    });
  }
};
const SaveBusinessFlowSchema = SaveBusinessFlowBaseSchema.superRefine(validateDetailedFlowSteps);
const SaveBusinessFlowBatchItemSchema = SaveBusinessFlowBaseSchema.omit({
  repoPath: true,
}).superRefine(validateDetailedFlowSteps);
const SaveBusinessFlowsBatchSchema = z.object({
  repoPath: z.string().optional(),
  flows: z.array(SaveBusinessFlowBatchItemSchema).min(1).max(40),
});
const GetModuleWorkpackSchema = z.object({
  repoPath: z.string().optional(),
  domain: z.string().optional(),
  detailLevel: z.enum(['outline', 'all']).optional().default('outline'),
  maxFlows: z.number().int().min(1).max(50).optional().default(25),
});
const AppSaveBusinessFlowSchema = SaveBusinessFlowBaseSchema.extend({
  repoPath: z.string().min(1),
}).superRefine(validateDetailedFlowSteps);
const SaveBusinessOutlineItemSchema = z.object({
  id: z.string().optional(),
  title: z.string().min(1),
  description: z.string().min(1),
  tags: z.array(z.string()).optional(),
  domainPath: z.array(z.string().min(1)).min(1),
  actor: z.string().optional(),
  triggerKind: z.enum(['ui_action', 'api', 'cron', 'event', 'webhook', 'manual']).optional(),
  entryLabel: z.string().optional(),
  sourceKind: z.enum(['process', 'route', 'symbol', 'manual']).default('route'),
  sourceRef: z.string().min(1),
  entryRefs: z.array(BusinessCodeRefSchema).optional(),
});
const SaveBusinessOutlinesSchema = z.object({
  repoPath: z.string().optional(),
  flows: z.array(SaveBusinessOutlineItemSchema).min(1).max(100),
});
const ProjectModuleNoteSchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
  role: z.enum(['frontend', 'backend', 'shared', 'other']),
  techStack: z.string().optional(),
  summary: z.string().min(1),
});
const SaveProjectOverviewSchema = z.object({
  repoPath: z.string().optional(),
  summary: z.string().min(1),
  problemSolved: z.string().min(1),
  actors: z.array(z.string()).default([]),
  modules: z.array(ProjectModuleNoteSchema).default([]),
});
const FindBusinessByCodeSchema = z.object({
  repoPath: z.string().min(1),
  symbolUid: z.string().optional(),
  symbolName: z.string().optional(),
  filePath: z.string().optional(),
});
const FlowIdSchema = z.object({
  repoPath: z.string().min(1),
  flowId: z.string().min(1),
});
// 整体业务流程 / 可选泳道「业务路线」入参校验定义
const BusinessJourneyLaneSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  kind: z.enum(['actor', 'frontend', 'backend', 'async', 'external', 'data']).optional(),
  description: z.string().optional(),
});
const BusinessJourneyNodeSchema = z.object({
  id: z.string().min(1),
  // 泳道 ID 改为可选，整体流程模式下可省略，由存储层自动归入默认通道
  laneId: z.string().min(1).optional(),
  title: z.string().min(1),
  summary: z.string().min(1),
  nodeKind: z.enum(['start', 'action', 'decision', 'manual', 'async', 'end', 'error']).optional(),
  stage: z.string().optional(),
  stateChange: z.string().optional(),
  rules: z.array(z.string()).optional(),
  linkedFlowIds: z.array(z.string()).optional(),
  codeRefs: z.array(BusinessCodeRefSchema).optional(),
  confidence: z.enum(['verified', 'inferred', 'unconfirmed']).optional(),
  evidenceNote: z.string().optional(),
});
const BusinessJourneyEdgeSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  label: z.string().optional(),
  kind: z.enum(['normal', 'branch', 'error', 'async']).optional(),
});
const SaveBusinessJourneyBaseSchema = z.object({
  id: z.string().optional(),
  repoPath: z.string().optional(),
  title: z.string().min(1),
  description: z.string().min(1),
  category: z.enum(['main_flow', 'entity_lifecycle', 'role_journey']).default('main_flow'),
  entityName: z.string().optional(),
  trigger: z.string().optional(),
  outcome: z.string().optional(),
  tags: z.array(z.string()).optional(),
  // 泳道定义改为可选；省略时自动归入单一整体流程通道
  lanes: z.array(BusinessJourneyLaneSchema).optional(),
  nodes: z.array(BusinessJourneyNodeSchema).min(1),
  edges: z.array(BusinessJourneyEdgeSchema).optional(),
});
const SaveBusinessJourneyBatchItemSchema = SaveBusinessJourneyBaseSchema.omit({
  repoPath: true,
});
const SaveBusinessJourneysBatchSchema = z.object({
  repoPath: z.string().optional(),
  // 设为 true 时用本次提交的整体流程替换旧的碎片化业务路线，默认 false 保持增量合并
  replaceExisting: z.boolean().optional().default(false),
  journeys: z.array(SaveBusinessJourneyBatchItemSchema).min(1).max(20),
});
const ListBusinessJourneysSchema = z.object({
  repoPath: z.string().optional(),
  category: z.enum(['main_flow', 'entity_lifecycle', 'role_journey']).optional(),
  query: z.string().optional(),
  compact: z.boolean().optional().default(false),
});
/** 单条或批量（最多 5 条）精准读取业务路线的入参校验 */
const GetBusinessJourneySchema = z
  .object({
    repoPath: z.string().optional(),
    journeyId: z.string().trim().min(1, 'journeyId 不能为空').optional(),
    journeyIds: z
      .array(z.string().trim().min(1, 'journeyIds 中的 ID 不能为空'))
      .min(1, 'journeyIds 至少需要 1 条 ID')
      .max(5, 'journeyIds 单次最多精准读取 5 条业务路线')
      .optional(),
    includeLinkedFlows: z.boolean().optional().default(false),
  })
  .superRefine((val, ctx) => {
    validateSingleOrBatchIds(
      val.journeyId,
      val.journeyIds,
      'journeyId',
      'journeyIds',
      '业务路线',
      ctx,
    );
  });
const AckBusinessJourneysSchema = z.object({
  repoPath: z.string().optional(),
  journeyIds: z.array(z.string().min(1)).min(1),
});
const AppSaveBusinessJourneySchema = SaveBusinessJourneyBaseSchema.extend({
  repoPath: z.string().min(1),
});
const JourneyIdSchema = z.object({
  repoPath: z.string().min(1),
  journeyId: z.string().min(1),
});
const InspectRouteSchema = z.object({
  repoPath: z.string().optional(),
  sourceKind: z.enum(['process', 'route', 'symbol']),
  target: z.string().min(1),
  includeSnippets: z.boolean().optional().default(true),
});
/** 轻量检查业务资产版本号的入参校验 */
const GetAtlasRevisionSchema = z.object({
  repoPath: z.string().optional(),
});
/** 画布导出 SVG / PNG 落盘工具的入参校验 */
const SaveExportedAssetSchema = z.object({
  rootPath: z.string().optional(),
  format: z.enum(['svg', 'png']),
  content: z.string().min(1, '导出内容不能为空'),
  destination: z.enum(['workspace', 'downloads', 'desktop']).optional().default('workspace'),
  relPath: z.string().optional(),
  fileName: z.string().optional(),
});

const APP_ONLY_META = { ui: { visibility: ['app'] } };

// 对话与工作台共用符号搜索参数，模型侧支持省略 repoPath 自动识别当前工作区或组合项目。
const searchSymbolsInput = {
  type: 'object',
  properties: {
    repoPath: { type: 'string', description: '可选：单仓路径或组合标识 group:<id>' },
    query: { type: 'string' },
    includeTests: { type: 'boolean' },
  },
  required: ['query'],
  additionalProperties: false,
};

// 业务路线单条与批量保存工具共用的核心字段 JSON Schema，避免重复定义 steps/codeRefs 等嵌套结构
const BUSINESS_FLOW_ITEM_PROPERTIES = {
  id: {
    type: 'string',
    description:
      '可选：将待深挖骨架升级为已深挖或局部增量更新时务必传入原 id（保留原有业务域并自动刷新锚定文件 SHA-256 指纹）',
  },
  title: { type: 'string', description: '业务动作标题，如「用户取消订单」' },
  description: { type: 'string', description: '一句话业务说明' },
  tags: { type: 'array', items: { type: 'string' }, description: '可选业务标签' },
  domainPath: {
    type: 'array',
    items: { type: 'string' },
    description: '业务树归属路径，如 ["交易", "订单"]',
  },
  actor: { type: 'string', description: '发起角色或触发方，如 "买家" / "定时任务"' },
  triggerKind: {
    type: 'string',
    enum: ['ui_action', 'api', 'cron', 'event', 'webhook', 'manual'],
    description: '触发类型（界面操作 / 接口 / 定时任务 / 事件 / 回调 / 手工）',
  },
  entryLabel: { type: 'string', description: '人话入口描述，如 "订单详情页 → 取消订单按钮"' },
  sourceKind: { type: 'string', enum: ['process', 'route', 'symbol', 'manual'] },
  sourceRef: { type: 'string', description: '关联的底层代码入口标识' },
  detailLevel: {
    type: 'string',
    enum: ['outline', 'detailed'],
    description: '可选：默认 detailed；批量登记待深挖骨架请使用 atlas_save_business_outlines',
  },
  entryRefs: {
    type: 'array',
    description: '可选：业务入口代码定位（可直接跳源码及参与变更标脏）',
    items: {
      type: 'object',
      properties: {
        symbolUid: { type: 'string' },
        symbolName: { type: 'string' },
        filePath: { type: 'string' },
        line: { type: 'number' },
        role: { type: 'string' },
      },
      required: ['symbolName', 'filePath'],
    },
  },
  steps: {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        summary: { type: 'string' },
        lane: { type: 'string' },
        condition: { type: 'string' },
        isErrorPath: { type: 'boolean' },
        collapsedNoise: { type: 'array', items: { type: 'string' } },
        dataSources: {
          type: 'array',
          description: '取数来源清单：写清数据表/字典/时序库名称、关键字段名及筛选/排序/时间窗口径',
          items: {
            type: 'object',
            properties: {
              source: { type: 'string', description: '表名、字典编码或外部数据源名称' },
              fields: { type: 'array', items: { type: 'string' }, description: '涉及的关键字段名' },
              filter: { type: 'string', description: '查询条件、排序规则、时间窗口或去重口径' },
            },
            required: ['source'],
          },
        },
        inputs: {
          type: 'array',
          items: { type: 'string' },
          description: '这一步接收的输入字段或用户交互参数（精确到字段名与含义）',
        },
        outputs: {
          type: 'array',
          items: { type: 'string' },
          description: '这一步产出的返回字段或计算结果（精确到字段名与含义）',
        },
        formula: {
          type: 'string',
          description: '核心计算/换算公式（精确到字段四则运算或汇总逻辑，如液位高度、温压均值怎么算）',
        },
        rules: {
          type: 'array',
          items: { type: 'string' },
          description: '关键业务规则、单位换算、阈值判定、空值兜底或前后端字段契约差异',
        },
        uiEffect: {
          type: 'string',
          description: '页面/Canvas/图表呈现与交互联动效果（只写字段如何驱动展示变化，不写渲染框架 API 细节）',
        },
        confidence: {
          type: 'string',
          enum: ['verified', 'inferred', 'unconfirmed'],
          description: '规则证据状态：verified=源码实锤, inferred=合理推断, unconfirmed=待确认',
        },
        evidenceNote: {
          type: 'string',
          description: '证据说明或待确认缺口（如“仅前端隐藏按钮，后端未见校验”）',
        },
        codeRefs: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              symbolUid: { type: 'string' },
              symbolName: { type: 'string' },
              filePath: { type: 'string' },
              line: { type: 'number' },
              role: { type: 'string' },
            },
            required: ['symbolName', 'filePath'],
          },
        },
      },
      required: ['id', 'title', 'summary', 'codeRefs'],
    },
  },
  edges: {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        from: { type: 'string' },
        to: { type: 'string' },
        label: { type: 'string' },
        kind: { type: 'string', enum: ['normal', 'branch', 'error', 'async'] },
      },
      required: ['from', 'to'],
    },
  },
};

/** 整体业务流程「业务路线」单条与批量保存工具共用的核心字段 JSON Schema */
const BUSINESS_JOURNEY_ITEM_PROPERTIES = {
  id: {
    type: 'string',
    description: '可选：更新已有业务路线时传入原 id（自动保留创建时间并重算直挂源码指纹）',
  },
  title: { type: 'string', description: '整体业务路线标题，如「设备故障上报、计划派单到作业验收闭环」' },
  description: { type: 'string', description: '一句话说明这条整体业务流程从前置准备到闭环的目标' },
  category: {
    type: 'string',
    enum: ['main_flow', 'entity_lifecycle', 'role_journey'],
    description: '视角分类（默认优先使用 main_flow=端到端整体主流程；除非必要，勿拆出多条 entity_lifecycle / role_journey 碎片）',
  },
  entityName: { type: 'string', description: '可选：围绕的核心业务实体，如「故障单」「应急任务」' },
  trigger: { type: 'string', description: '可选：业务起点触发条件' },
  outcome: { type: 'string', description: '可选：预期终态结果' },
  tags: { type: 'array', items: { type: 'string' }, description: '可选业务标签' },
  lanes: {
    type: 'array',
    description: '可选：业务角色/阶段泳道定义（整体流程模式可省略，系统自动归入单一整体通道；切忌按微服务或单个页面拆泳道）',
    items: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        label: { type: 'string', description: '泳道名称，如「组织与基础准备」「现场作业」「验收归档」' },
        kind: {
          type: 'string',
          enum: ['actor', 'frontend', 'backend', 'async', 'external', 'data'],
          description: '泳道角色类型',
        },
        description: { type: 'string', description: '可选泳道职责说明' },
      },
      required: ['id', 'label'],
    },
  },
  nodes: {
    type: 'array',
    minItems: 1,
    description: '整体流程中的业务环节节点（按菜单/业务操作先后依赖串联，可关联功能路线卡片或直挂代码锚点）',
    items: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        laneId: { type: 'string', description: '可选：所属泳道 ID（省略时自动归入默认整体流程通道）' },
        title: { type: 'string', description: '环节名称（业务动作级，严禁写单接口 if/else 代码细节）' },
        summary: { type: 'string', description: '环节业务说明' },
        nodeKind: {
          type: 'string',
          enum: ['start', 'action', 'decision', 'manual', 'async', 'end', 'error'],
        },
        stage: { type: 'string', description: '所属业务阶段（用于整体流程图卡片分组徽标，如「前置准备」「计划派单」「现场作业」「验收闭环」）' },
        stateChange: { type: 'string', description: '可选状态跃迁，如「已上报 → 待派工 → 已验收」' },
        rules: { type: 'array', items: { type: 'string' }, description: '关键业务前置依赖或分支流转规则' },
        linkedFlowIds: {
          type: 'array',
          items: { type: 'string' },
          description: '关联的功能路线 ID 列表（强联动标脏并支持双向跳转）',
        },
        codeRefs: {
          type: 'array',
          description: '可选：未关联功能路线时直接挂载的源码锚点',
          items: {
            type: 'object',
            properties: {
              symbolUid: { type: 'string' },
              symbolName: { type: 'string' },
              filePath: { type: 'string' },
              line: { type: 'number' },
              role: { type: 'string' },
            },
            required: ['symbolName', 'filePath'],
          },
        },
        confidence: {
          type: 'string',
          enum: ['verified', 'inferred', 'unconfirmed'],
        },
        evidenceNote: { type: 'string' },
      },
      required: ['id', 'title', 'summary'],
    },
  },
  edges: {
    type: 'array',
    description: '环节间有向流转边（支持分支、异常回退、异步触发）',
    items: {
      type: 'object',
      properties: {
        from: { type: 'string' },
        to: { type: 'string' },
        label: { type: 'string' },
        kind: { type: 'string', enum: ['normal', 'branch', 'error', 'async'] },
      },
      required: ['from', 'to'],
    },
  },
};

/** 工具定义清单：仅开放入口与功能/业务路线协同工具给模型，其余高频内部操作设为 visibility: ["app"] */
const TOOLS = [
  {
    name: 'open_dev_atlas',
    title: 'Dev Atlas',
    description:
      '打开 Dev Atlas 一体化研发工作台（目录树文件编辑、Markdown 预览、代码调用路线图谱、功能路线思维导图与端到端整体业务路线流程图）；可指定项目根目录、文件或直接定位到某条调用路线。',
    inputSchema: {
      type: 'object',
      properties: {
        rootPath: { type: 'string', description: '可选：要打开的项目根目录路径' },
        filePath: { type: 'string', description: '可选：在文件编辑视图中立即打开的文件路径' },
        tab: {
          type: 'string',
          enum: ['editor', 'code', 'feature', 'business'],
          description: '可选：初始视图页签（editor=文件编辑, code=代码路线, feature=功能路线, business=业务路线）',
        },
        mode: {
          type: 'string',
          enum: ['files', 'processes', 'routes', 'symbols'],
          description: '可选：代码路线入口模式',
        },
        target: { type: 'string', description: '可选：要立即定位的执行流名、路由或符号名称' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      // 让用户从 Codex 会话的新标签页或全局侧栏直接打开工作台。
      'openai/ui': { entrypoints: [{ type: 'thread' }, { type: 'global' }] },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Dev Atlas' },
          { type: 'global', title: 'Dev Atlas' },
        ],
      },
    },
  },
  {
    name: 'atlas_list_workspaces',
    title: '列出可用项目与组合工作区',
    description:
      '列出当前对话活跃工作区、所有多文件夹组合项目（含 group:<id> 与各成员别名/绝对路径）以及已建立代码索引的单仓项目，方便在跨独立文件夹检索时选择正确的 repoPath。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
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
    name: 'atlas_project_overview',
    title: '全仓业务与跨端接口侦察',
    description:
      '自动探测项目子目录（含多模块微服务与前端子项目）、全量未截断模块功能账本（moduleBuckets/inventoryStats）、前端页面目录（frontendPages）、前后端已配对/未配对接口清单、后台定时任务/事件消费入口以及已有业务逻辑树；支持 includeRouteDetails=false 先拿全仓总账，再用 moduleFilter 按模块拉取完整明细。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: '可选：项目根目录，省略则自动识别当前项目' },
        moduleFilter: {
          type: 'string',
          description: '可选：按模块名或路径片段筛选接口与后台任务明细（放宽至 200 条并全量补全调用方）',
        },
        includeRouteDetails: {
          type: 'boolean',
          description: '可选：是否返回接口明细数组（默认 true；全仓盘点阶段可传 false 仅取全量 moduleBuckets 账本）',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'atlas_save_project_overview',
    title: '保存项目业务概览',
    description:
      '保存项目一句话定位、解决的核心问题、主要角色以及前后端子模块职责说明，展示在 Dev Atlas「功能路线」顶部供新成员快速了解项目。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: '可选：项目根目录，省略则自动识别当前项目' },
        summary: { type: 'string', description: '项目一句话定位' },
        problemSolved: { type: 'string', description: '项目核心解决什么业务问题' },
        actors: { type: 'array', items: { type: 'string' }, description: '主要参与角色列表' },
        modules: {
          type: 'array',
          description: '前后端与公共子模块分工说明',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              path: { type: 'string' },
              role: { type: 'string', enum: ['frontend', 'backend', 'shared', 'other'] },
              techStack: { type: 'string' },
              summary: { type: 'string' },
            },
            required: ['name', 'path', 'role', 'summary'],
          },
        },
      },
      required: ['summary', 'problemSolved'],
      additionalProperties: false,
    },
  },
  {
    name: 'atlas_save_business_flow',
    title: '保存功能路线到 Dev Atlas',
    description:
      '将深挖完成的原子功能动作（归属业务域路径、发起人、触发方式、前后端步骤、证据可信度与源码锚点）持久化保存，供 Dev Atlas「功能路线」思维导图展示与双向反查。将「待深挖骨架（outline）」升级为「已深挖（detailed）」或局部增量同步时，务必传入原有 id。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: '可选：所属项目根目录，省略则自动识别当前项目' },
        ...BUSINESS_FLOW_ITEM_PROPERTIES,
      },
      required: ['title', 'description', 'sourceKind', 'sourceRef'],
      additionalProperties: false,
    },
  },
  {
    name: 'atlas_save_business_flows',
    title: '批量保存已深挖的功能路线',
    description:
      '面向「功能路线」模块级深挖与并发子代理，在跨进程文件锁保护下一次性批量保存多条带完整源码步骤的功能卡片并原地升级骨架，仅返回极简进度回执（不回显整份 steps JSON），避免刷爆上下文。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: '可选：所属项目根目录，省略则自动识别当前项目' },
        flows: {
          type: 'array',
          minItems: 1,
          maxItems: 40,
          description: '待批量保存的完整功能路线清单（每批最多 40 条）',
          items: {
            type: 'object',
            properties: BUSINESS_FLOW_ITEM_PROPERTIES,
            required: ['title', 'description', 'sourceKind', 'sourceRef'],
            additionalProperties: false,
          },
        },
      },
      required: ['flows'],
      additionalProperties: false,
    },
  },
  {
    name: 'atlas_get_module_workpack',
    title: '获取单模块待深挖工作包',
    description:
      '为干净上下文子代理或无状态串行续挖提供单个功能模块的极简任务包（含待深挖骨架 ID、按共享频次聚类排序的核心文件列表 clusteredFiles、同域已深挖标题与全仓剩余模块队列 pendingDomains）；省略 domain 时自动领取待挖最多的下一个模块。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: '可选：项目根目录，省略则自动识别当前项目' },
        domain: {
          type: 'string',
          description: '可选：目标业务域前缀（如 "交易" 或 "交易/订单"）；省略时自动领取待挖最多模块',
        },
        detailLevel: {
          type: 'string',
          enum: ['outline', 'all'],
          description: '可选：outline（默认，仅取待深挖骨架）或 all（含已深挖条目的全量模块复查）',
        },
        maxFlows: {
          type: 'number',
          description: '可选：单批最多返回条数（1~50，默认 25；超大模块可分批领取）',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'atlas_save_business_outlines',
    title: '批量登记功能目录骨架',
    description:
      '全仓「功能路线」梳理阶段 1 专用：一次性批量把全部业务模块的功能清单登记为「待深挖骨架（detailLevel: "outline"）」，确保大系统 100% 挂上导图不遗漏。内置幂等去重并严格跳过已深挖（detailed）路线，绝不覆盖已有详细步骤。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: '可选：所属项目根目录，省略则自动识别当前项目' },
        flows: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          description: '待登记的功能骨架列表（每批最多 100 条）',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '可选：更新已有骨架时传入原 id' },
              title: { type: 'string', description: '功能动作标题，如「新增设备台账」' },
              description: { type: 'string', description: '一句话功能用途说明' },
              domainPath: {
                type: 'array',
                minItems: 1,
                items: { type: 'string' },
                description: '所属业务域路径，如 ["设备管理", "台账"]',
              },
              actor: { type: 'string', description: '发起角色或触发方' },
              triggerKind: {
                type: 'string',
                enum: ['ui_action', 'api', 'cron', 'event', 'webhook', 'manual'],
              },
              entryLabel: { type: 'string', description: '人话页面/任务入口描述' },
              sourceKind: {
                type: 'string',
                enum: ['process', 'route', 'symbol', 'manual'],
                description: '默认 route',
              },
              sourceRef: { type: 'string', description: '底层路由、定时任务名或页面组件标识' },
              tags: { type: 'array', items: { type: 'string' } },
              entryRefs: {
                type: 'array',
                description: '可选：入口页面/接口源码定位',
                items: {
                  type: 'object',
                  properties: {
                    symbolUid: { type: 'string' },
                    symbolName: { type: 'string' },
                    filePath: { type: 'string' },
                    line: { type: 'number' },
                    role: { type: 'string' },
                  },
                  required: ['symbolName', 'filePath'],
                },
              },
            },
            required: ['title', 'description', 'domainPath', 'sourceRef'],
            additionalProperties: false,
          },
        },
      },
      required: ['flows'],
      additionalProperties: false,
    },
  },
  {
    name: 'atlas_list_business_flows',
    title: '列出已保存的功能路线',
    description:
      '读取指定项目在 Dev Atlas「功能路线」中已沉淀的项目概览、全仓统计与功能卡片（含取数表字段、计算公式、页面联动口径、源码锚点以及文件级精准标脏信息 stale/changedFiles/changedStepIds）。支持按 query、domain 或 detailLevel（outline/detailed）过滤；推荐先用 compact=true 扫描轻量摘要拿到 id，再用 atlas_get_business_flow 精准读明细以节省上下文。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: '可选：项目根目录，省略则自动识别当前项目' },
        query: {
          type: 'string',
          description: '可选：按功能名称、模块、表名、字段名或公式关键词过滤已保存的功能路线',
        },
        domain: {
          type: 'string',
          description: '可选：按业务域前缀过滤（如 "交易/订单"）',
        },
        detailLevel: {
          type: 'string',
          enum: ['outline', 'detailed'],
          description: '可选：仅列出待深挖骨架（outline）或已深挖功能（detailed）',
        },
        compact: {
          type: 'boolean',
          description: '可选：设为 true 时仅返回轻量摘要（省略 steps/edges/fileHashes），用于全仓盘点、进度核验、串联业务路线及查找 stale 路线，大幅节省上下文',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'atlas_get_business_flow',
    title: '精准读取单条或批量功能路线明细',
    description:
      '按功能路线 ID 精准读取 1~5 条功能卡片的完整步骤明细（steps、edges、codeRefs、取数表字段、计算公式与实时标脏状态 stale/changedFiles/changedStepIds），兼容单仓库与 group:<id> 组合项目。推荐先通过 atlas_list_business_flows(compact=true) 拿 id 后再精准读取，避免误拉无关卡片浪费上下文。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: {
          type: 'string',
          description: '可选：项目根目录或组合工作区 group:<id>，省略则自动识别当前项目',
        },
        flowId: {
          type: 'string',
          description: '可选：单条功能路线 ID（与 flowIds 二选一）',
        },
        flowIds: {
          type: 'array',
          minItems: 1,
          maxItems: 5,
          items: { type: 'string' },
          description: '可选：批量精准读取的功能路线 ID 列表（1~5 条，与 flowId 二选一）',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'atlas_ack_business_flows',
    title: '确认功能路线无变更并刷新指纹',
    description:
      '核对确认功能口径未变化（如仅修改注释、日志、纯样式或无关重构）后，按 flowIds 批量重算并刷新锚定源码文件的 SHA-256 指纹（fileHashes），直接清除「源码已变更」黄标；绝对不修改任何功能步骤、公式、取数口径或说明内容。若锚定文件缺失会如实标记 stillStale: true，提示改用 atlas_save_business_flow 更新代码锚点。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: '可选：项目根目录，省略则自动识别当前项目' },
        flowIds: {
          type: 'array',
          minItems: 1,
          items: { type: 'string' },
          description: '需要刷新指纹并清除变更标记的功能路线 id 列表',
        },
      },
      required: ['flowIds'],
      additionalProperties: false,
    },
  },
  // -------------------- 整体业务流程「业务路线」模型可见工具 --------------------
  {
    name: 'atlas_list_business_journeys',
    title: '列出已保存的业务路线（整体流程图）',
    description:
      '读取指定项目在 Dev Atlas「业务路线」中沉淀的端到端整体业务流程（含跨菜单主流程 main_flow、可选泳道、关联功能联动标脏状态与直挂源码指纹检测）；推荐先用 compact=true 扫列表拿 id，再用 atlas_get_business_journey 精准读明细以节省上下文。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: '可选：项目根目录，省略则自动识别当前项目' },
        category: {
          type: 'string',
          enum: ['main_flow', 'entity_lifecycle', 'role_journey'],
          description: '可选：按视角分类过滤',
        },
        query: {
          type: 'string',
          description: '可选：按标题、实体名、泳道、环节或规则关键词过滤',
        },
        compact: {
          type: 'boolean',
          description: '可选：设为 true 时仅返回轻量摘要（省略 nodes/edges/fileHashes）',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'atlas_get_business_journey',
    title: '精准读取单条或批量业务路线明细',
    description:
      '按业务路线 ID 精准读取 1~5 条整体业务流程的完整明细（lanes、nodes、edges、关联功能卡片与实时双轨标脏状态 stale/changedFiles/changedNodeIds/staleFlowIds），兼容单仓库与 group:<id> 组合项目；设置 includeLinkedFlows=true 可顺带返回关联功能卡片的轻量摘要（linkedFlows），减少二次往返查询。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: {
          type: 'string',
          description: '可选：项目根目录或组合工作区 group:<id>，省略则自动识别当前项目',
        },
        journeyId: {
          type: 'string',
          description: '可选：单条业务路线 ID（与 journeyIds 二选一）',
        },
        journeyIds: {
          type: 'array',
          minItems: 1,
          maxItems: 5,
          items: { type: 'string' },
          description: '可选：批量精准读取的业务路线 ID 列表（1~5 条，与 journeyId 二选一）',
        },
        includeLinkedFlows: {
          type: 'boolean',
          description: '可选：设为 true 时顺带返回关联功能卡片的轻量摘要（linkedFlows），方便一次读全不反复查询',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'atlas_save_business_journey',
    title: '保存单条业务路线（整体流程图）',
    description:
      '将端到端整体业务流程保存到 Dev Atlas「业务路线」视图（优先按跨菜单业务先后依赖串联完整主线，lanes 与 laneId 可选）；节点支持通过 linkedFlowIds 挂载功能路线卡片、通过 codeRefs 直挂源码或作为人工环节。更新已有路线时传入原 id。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: '可选：所属项目根目录，省略则自动识别当前项目' },
        ...BUSINESS_JOURNEY_ITEM_PROPERTIES,
      },
      required: ['title', 'description', 'nodes'],
      additionalProperties: false,
    },
  },
  {
    name: 'atlas_save_business_journeys',
    title: '批量保存业务路线（整体流程图）',
    description:
      '在跨进程文件锁保护下批量保存整体业务流程（最多 20 条，通常 1~4 条整体主流程即可，严禁拆成大量碎片小路线）。支持 replaceExisting=true 一次性替换旧的碎片化业务路线，默认 false 保留增量合并语义。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: '可选：所属项目根目录，省略则自动识别当前项目' },
        replaceExisting: {
          type: 'boolean',
          description: '可选：设为 true 时用本次提交的整体流程替换原有碎片化业务路线；默认 false 执行增量合并',
        },
        journeys: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          description: '待保存的整体业务路线清单（通常 1~4 条端到端完整流程，每批最多 20 条）',
          items: {
            type: 'object',
            properties: BUSINESS_JOURNEY_ITEM_PROPERTIES,
            required: ['title', 'description', 'nodes'],
            additionalProperties: false,
          },
        },
      },
      required: ['journeys'],
      additionalProperties: false,
    },
  },
  {
    name: 'atlas_ack_business_journeys',
    title: '确认业务路线直挂源码无变更并刷新指纹',
    description:
      '核对确认业务路线节点直挂的 codeRefs 源码未影响流转逻辑后，批量刷新其 SHA-256 指纹；若节点关联的功能路线卡片本身仍处于 stale 状态，会在 stillStaleFlowIds 中如实保留并提示同步对应功能路线。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: '可选：项目根目录，省略则自动识别当前项目' },
        journeyIds: {
          type: 'array',
          minItems: 1,
          items: { type: 'string' },
          description: '需要刷新直挂源码指纹的业务路线 id 列表',
        },
      },
      required: ['journeyIds'],
      additionalProperties: false,
    },
  },
  // -------------------- 以下均为仅 UI 内部调用工具（visibility: ["app"]） --------------------
  {
    name: 'app_get_state',
    title: '获取工作台持久化状态',
    description: '读取默认项目根目录、常用目录历史和界面偏好（仅 UI 内部调用）',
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
    name: 'app_reveal_file',
    title: '在 Finder 中显示所选条目',
    description: '在 Finder 中显示项目内选中的文件或文件夹（仅 UI 内部调用）',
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
    name: 'app_copy_path',
    title: '复制所选条目的路径',
    description: '复制文件或文件夹相对路径或绝对路径（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        rootPath: { type: 'string' },
        relPath: { type: 'string' },
        format: { type: 'string', enum: ['relative', 'absolute'] },
      },
      required: ['rootPath', 'relPath', 'format'],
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
  {
    name: 'app_save_exported_asset',
    title: '保存导出画布图片或矢量图',
    description:
      '安全将前端序列化的 SVG 文本或 Base64 PNG 图片写入当前工作区（支持 group:<id>）或用户 Downloads/Desktop 目录（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        rootPath: {
          type: 'string',
          description: '可选：单仓路径或组合标识 group:<id>，省略时自动解析当前工作区',
        },
        format: { type: 'string', enum: ['svg', 'png'] },
        content: {
          type: 'string',
          description: 'SVG UTF-8 文本或 PNG Base64 字符串（支持 data:image/png;base64, 前缀，上限 20 MiB）',
        },
        destination: {
          type: 'string',
          enum: ['workspace', 'downloads', 'desktop'],
          description: '落盘目标位置，默认 workspace',
        },
        relPath: {
          type: 'string',
          description: 'workspace 模式下的相对保存路径（如 docs/exports/flow.svg 或 <alias>/...），省略时默认 docs/exports/',
        },
        fileName: {
          type: 'string',
          description: '可选：默认导出文件名（downloads/desktop 模式自动防重名覆盖）',
        },
      },
      required: ['format', 'content'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  // ---------- 代码与业务路线内部工具 ----------
  {
    name: 'app_list_projects',
    title: '列出项目与索引状态',
    description: '列出所有已扫描及活跃工作区项目（仅 UI 内部调用）',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_scan_project',
    title: '扫描或重扫项目索引',
    description: '后台运行 gitnexus analyze --index-only（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: { repoPath: { type: 'string' }, force: { type: 'boolean' } },
      required: ['repoPath'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_get_scan_job',
    title: '查询扫描任务进度',
    description: '轮询扫描子进程进度与日志（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string' } },
      required: ['jobId'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_cancel_scan_job',
    title: '取消扫描任务',
    description: '中止后台扫描子进程（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string' } },
      required: ['jobId'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_delete_project',
    title: '删除项目索引或业务数据',
    description: '执行两档删除：index_only 仅删代码索引，all 彻底删除（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        mode: { type: 'string', enum: ['index_only', 'all'] },
      },
      required: ['repoPath', 'mode'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_prune_missing_projects',
    title: '清理路径失效项目',
    description: '批量移除本地目录已不存在的注册表僵尸记录（仅 UI 内部调用）',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: APP_ONLY_META,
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
    name: 'app_list_business_flows',
    title: '读取业务路线清单',
    description: '列出当前项目所有业务路线及过期状态（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: { repoPath: { type: 'string' } },
      required: ['repoPath'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_save_business_flow',
    title: '保存业务路线',
    description: '保存或更新业务路线内容（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        repoPath: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        domainPath: { type: 'array', items: { type: 'string' } },
        actor: { type: 'string' },
        triggerKind: {
          type: 'string',
          enum: ['ui_action', 'api', 'cron', 'event', 'webhook', 'manual'],
        },
        entryLabel: { type: 'string' },
        sourceKind: { type: 'string', enum: ['process', 'route', 'symbol', 'manual'] },
        sourceRef: { type: 'string' },
        detailLevel: { type: 'string', enum: ['outline', 'detailed'] },
        entryRefs: { type: 'array' },
        steps: { type: 'array' },
        edges: { type: 'array' },
      },
      required: ['repoPath', 'title', 'description', 'sourceKind', 'sourceRef', 'steps'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_save_project_overview',
    title: '保存项目业务概览',
    description: '在界面内保存项目业务概览与模块分工说明（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        summary: { type: 'string' },
        problemSolved: { type: 'string' },
        actors: { type: 'array', items: { type: 'string' } },
        modules: { type: 'array' },
      },
      required: ['repoPath', 'summary', 'problemSolved'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_export_business_tree_md',
    title: '导出整仓业务逻辑树文档',
    description: '将项目概览与全部业务动作树导出为新人上手手册 Markdown（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: { repoPath: { type: 'string' } },
      required: ['repoPath'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_find_business_by_code',
    title: '按代码锚点反查关联业务',
    description: '按符号 UID、符号名或文件路径查询影响到的业务动作（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        symbolUid: { type: 'string' },
        symbolName: { type: 'string' },
        filePath: { type: 'string' },
      },
      required: ['repoPath'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_delete_business_flow',
    title: '删除业务路线',
    description: '删除指定业务路线（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: { repoPath: { type: 'string' }, flowId: { type: 'string' } },
      required: ['repoPath', 'flowId'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_export_business_flow_md',
    title: '导出功能路线文档',
    description: '将功能路线生成为 Markdown + Mermaid 文本（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: { repoPath: { type: 'string' }, flowId: { type: 'string' } },
      required: ['repoPath', 'flowId'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  // ---------- 跨角色泳道图「业务路线」UI 内部工具 ----------
  {
    name: 'app_list_business_journeys',
    title: '读取业务路线清单',
    description: '列出当前项目所有跨角色泳道图业务路线及联动标脏状态（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: { repoPath: { type: 'string' } },
      required: ['repoPath'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_save_business_journey',
    title: '保存业务路线',
    description: '在界面内创建或更新整体业务路线（支持可选泳道，仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        ...BUSINESS_JOURNEY_ITEM_PROPERTIES,
      },
      required: ['repoPath', 'title', 'description', 'nodes'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_delete_business_journey',
    title: '删除业务路线',
    description: '删除指定跨角色业务路线（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: { repoPath: { type: 'string' }, journeyId: { type: 'string' } },
      required: ['repoPath', 'journeyId'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_export_business_journey_md',
    title: '导出业务路线文档',
    description: '将单条跨角色业务路线生成为 Markdown + Mermaid 泳道图文档（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: { repoPath: { type: 'string' }, journeyId: { type: 'string' } },
      required: ['repoPath', 'journeyId'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_ack_business_journeys',
    title: '刷新业务路线直挂源码指纹',
    description: '在界面内刷新业务路线节点直挂源码的 SHA-256 指纹（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        journeyIds: { type: 'array', minItems: 1, items: { type: 'string' } },
      },
      required: ['repoPath', 'journeyIds'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_get_atlas_revision',
    title: '轻量获取业务路线版本号',
    description:
      '仅通过 stat 轻缓存检查功能路线与业务路线是否变化，绝不重算源码 SHA-256（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: {
          type: 'string',
          description: '可选：单仓路径或组合标识 group:<id>，省略时自动解析当前工作区',
        },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_pick_folders',
    title: '打开系统原生文件夹选择器',
    description: '调用 macOS / Windows / Linux 原生对话框多选或选择本地文件夹路径（仅 UI 内部调用）',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_save_workspace_group',
    title: '保存多文件夹组合项目',
    description: '创建或更新由多个独立文件夹逻辑聚合的组合项目（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        folders: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              alias: { type: 'string' },
            },
            required: ['path'],
          },
        },
      },
      required: ['name', 'folders'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_delete_workspace_group',
    title: '删除多文件夹组合项目',
    description: '移除组合项目配置并可选清理其挂接的业务路线，绝不删除成员文件夹代码索引（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        groupId: { type: 'string' },
        deleteFlows: { type: 'boolean' },
      },
      required: ['groupId'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
];

function appJsonResult(payload: Record<string, unknown>, textSummary?: string) {
  return {
    content: [{ type: 'text' as const, text: textSummary ?? JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

/** 统一解析单仓路径或组合项目标识/名称，返回规范化的 group:<id> 或仓库路径 */
async function resolveRepoOrGroupRef(
  store: StateStore,
  engine: EngineService,
  rawRepoPath: string,
): Promise<string> {
  const matchedGroup = await store.findGroupByRefOrName(rawRepoPath);
  if (matchedGroup) {
    return buildGroupRef(matchedGroup.id);
  }
  return engine.canonicalizeRepoPath(rawRepoPath);
}

/** 统一解析当前调用目标的规范化仓库/组合标识及其已索引 Commit（供精准读取工具共用） */
async function resolveBusinessTarget(
  server: Server,
  store: StateStore,
  engine: EngineService,
  repoPath: string | undefined,
  convId: string,
): Promise<{ canonical: string; currentCommit: string | undefined }> {
  const { rootPath } = await resolveOpenTarget(server, store, repoPath, undefined, convId);
  const canonical = await resolveRepoOrGroupRef(store, engine, rootPath);
  const currentCommit = await engine.getIndexedCommit(canonical);
  return { canonical, currentCommit };
}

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

    try {
      switch (name) {
        // -------------------- 模型可见工具 --------------------
        case 'open_dev_atlas': {
          const args = OpenSchema.parse(rawArgs);
          const { rootPath, filePath, activeWorkspaces, activeGroup } = await resolveOpenTarget(
            server,
            store,
            args.rootPath,
            args.filePath,
            convId,
          );
          const shouldPersist =
            Boolean(args.rootPath) ||
            Boolean(activeGroup) ||
            activeWorkspaces.includes(rootPath) ||
            rootPath !== os.homedir();
          const nextState = shouldPersist ? await store.recordRoot(rootPath) : await store.load();
          const initialTab: DevAtlasTab = args.tab ?? 'editor';
          const payload: OpenWorkspaceResult = {
            rootPath,
            ...(filePath ? { filePath } : {}),
            activeWorkspaces,
            recentRoots: nextState.recentRoots,
            workspaceGroups: nextState.workspaceGroups,
            ...(activeGroup ? { activeGroup } : {}),
            mdViewMode: nextState.mdViewMode,
            showIgnored: nextState.showIgnored,
            initialTab,
            ...(args.mode ? { initialMode: args.mode as CodeBrowseMode } : {}),
            ...(args.target ? { initialTarget: args.target } : {}),
          };
          const displayTarget = activeGroup ? `${activeGroup.name} (${rootPath})` : rootPath;
          const summary = filePath
            ? `已在 Dev Atlas 中打开 ${displayTarget} 并定位文件 ${filePath}`
            : `已在 Dev Atlas 中打开项目 ${displayTarget}（视图：${initialTab}）`;
          return appJsonResult(payload as unknown as Record<string, unknown>, summary);
        }

        case 'atlas_list_workspaces': {
          EmptySchema.parse(rawArgs);
          const [activeWorkspaces, state] = await Promise.all([
            discoverActiveWorkspaces(server, store, convId),
            store.load(),
          ]);
          const projects = await engine.listProjects(activeWorkspaces);
          const workspaceGroups = state.workspaceGroups.map((g) => ({
            repoPath: buildGroupRef(g.id),
            id: g.id,
            name: g.name,
            folders: g.folders,
          }));
          const indexedProjects = projects
            .filter((p) => !p.isGroup && p.indexed)
            .map((p) => ({
              repoPath: p.repoPath,
              name: p.name,
              freshness: p.freshness,
              stats: p.stats,
            }));
          const result = {
            activeWorkspaces,
            workspaceGroups,
            indexedProjects,
          };
          return appJsonResult(result, JSON.stringify(result, null, 2));
        }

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

        case 'atlas_project_overview': {
          const args = ProjectOverviewSchema.parse(rawArgs);
          const { rootPath } = await resolveOpenTarget(
            server,
            store,
            args.repoPath,
            undefined,
            convId,
          );
          const snapshot = await engine.getProjectOverviewSnapshot(rootPath, {
            moduleFilter: args.moduleFilter,
            includeRouteDetails: args.includeRouteDetails,
          });
          return appJsonResult(
            snapshot as unknown as Record<string, unknown>,
            JSON.stringify(snapshot, null, 2),
          );
        }

        case 'atlas_save_project_overview': {
          const args = SaveProjectOverviewSchema.parse(rawArgs);
          const { rootPath } = await resolveOpenTarget(
            server,
            store,
            args.repoPath,
            undefined,
            convId,
          );
          const canonical = await resolveRepoOrGroupRef(store, engine, rootPath);
          const overview = await flowStore.saveOverview(canonical, {
            summary: args.summary,
            problemSolved: args.problemSolved,
            actors: args.actors,
            modules: args.modules,
          });
          const grp = isGroupRef(canonical) ? await store.getGroup(canonical) : null;
          const displayName = grp?.name || path.basename(canonical);
          return appJsonResult(
            { repoPath: canonical, overview },
            `已保存项目「${displayName}」的业务概览（定位：${overview.summary}）。`,
          );
        }

        case 'atlas_save_business_flow': {
          const args = SaveBusinessFlowSchema.parse(rawArgs);
          const { rootPath } = await resolveOpenTarget(
            server,
            store,
            args.repoPath,
            undefined,
            convId,
          );
          const canonical = await resolveRepoOrGroupRef(store, engine, rootPath);
          const anchoredCommit = await engine.getIndexedCommit(canonical);
          const saved = await flowStore.saveFlow({
            id: args.id,
            repoPath: canonical,
            title: args.title,
            description: args.description,
            tags: args.tags,
            domainPath: args.domainPath,
            actor: args.actor,
            triggerKind: args.triggerKind,
            entryLabel: args.entryLabel,
            sourceKind: args.sourceKind,
            sourceRef: args.sourceRef,
            detailLevel: args.detailLevel,
            entryRefs: args.entryRefs,
            anchoredCommit,
            steps: args.steps,
            edges: args.edges,
          });
          const progress = await flowStore.getFlowProgress(canonical, saved.domainPath);
          const statusLabel = isOutlineFlow(saved) ? '待深挖骨架' : '已深挖';
          const parts = [
            `已保存业务路线「${saved.title}」（共 ${saved.steps.length} 个业务步骤，状态：${statusLabel}，id: ${saved.id}）。`,
            `当前项目进度：已深挖 ${progress.detailed} / 共 ${progress.total} 条（剩余 ${progress.outline} 条待深挖）。`,
          ];
          if (progress.remainingInDomain.length > 0) {
            parts.push(
              `本模块待深挖（前 ${progress.remainingInDomain.length} 条）：${progress.remainingInDomain
                .map((item) => `${item.id}（${item.title}）`)
                .join('、')}。`,
            );
          }
          return appJsonResult({ flow: saved, progress }, parts.join(''));
        }

        case 'atlas_save_business_flows': {
          const args = SaveBusinessFlowsBatchSchema.parse(rawArgs);
          const { rootPath } = await resolveOpenTarget(
            server,
            store,
            args.repoPath,
            undefined,
            convId,
          );
          const canonical = await resolveRepoOrGroupRef(store, engine, rootPath);
          const anchoredCommit = await engine.getIndexedCommit(canonical);
          const result = await flowStore.saveFlowsBatch(canonical, args.flows, anchoredCommit);
          const upgradedCount = result.saved.filter((item) => item.upgradedFromOutline).length;
          const remainingText =
            result.remainingDomains.length > 0
              ? `剩余待挖域：${result.remainingDomains
                  .map((d) => `${d.domain}(${d.outlineCount})`)
                  .join('、')}。`
              : '全仓所有待深挖骨架已 100% 完成。';
          const summary = [
            `已批量保存 ${result.saved.length} 条业务路线（其中从骨架升级 ${upgradedCount} 条）。`,
            `当前总进度：已深挖 ${result.stats.detailed} / 共 ${result.stats.total} 条（剩余 ${result.stats.outline} 条待深挖）。`,
            remainingText,
          ].join('');
          return appJsonResult(result as unknown as Record<string, unknown>, summary);
        }

        case 'atlas_get_module_workpack': {
          const args = GetModuleWorkpackSchema.parse(rawArgs);
          const { rootPath } = await resolveOpenTarget(
            server,
            store,
            args.repoPath,
            undefined,
            convId,
          );
          const canonical = await resolveRepoOrGroupRef(store, engine, rootPath);
          const workpack = await flowStore.getModuleWorkpack(canonical, {
            domain: args.domain,
            detailLevel: args.detailLevel,
            maxFlows: args.maxFlows,
          });
          return appJsonResult(
            workpack as unknown as Record<string, unknown>,
            JSON.stringify(workpack, null, 2),
          );
        }

        case 'atlas_save_business_outlines': {
          const args = SaveBusinessOutlinesSchema.parse(rawArgs);
          const { rootPath } = await resolveOpenTarget(
            server,
            store,
            args.repoPath,
            undefined,
            convId,
          );
          const canonical = await resolveRepoOrGroupRef(store, engine, rootPath);
          const anchoredCommit = await engine.getIndexedCommit(canonical);
          const result = await flowStore.saveOutlines(canonical, args.flows, anchoredCommit);
          const summary = [
            `已批量登记业务骨架：新增 ${result.created.length} 条、更新 ${result.updated.length} 条、跳过已深挖 ${result.skippedDetailed.length} 条。`,
            `当前总进度：已深挖 ${result.stats.detailed} / 共 ${result.stats.total} 条（待深挖 ${result.stats.outline} 条）。`,
          ].join('');
          return appJsonResult(result as unknown as Record<string, unknown>, summary);
        }

        case 'atlas_list_business_flows': {
          const args = ListBusinessFlowsSchema.parse(rawArgs);
          const { rootPath } = await resolveOpenTarget(
            server,
            store,
            args.repoPath,
            undefined,
            convId,
          );
          const canonical = await resolveRepoOrGroupRef(store, engine, rootPath);
          const currentCommit = await engine.getIndexedCommit(canonical);
          const [overview, allFlows] = await Promise.all([
            flowStore.getOverview(canonical),
            flowStore.listFlows(canonical, currentCommit),
          ]);
          const stats = summarizeFlowStats(allFlows);
          const matchedFlows = filterFlowsByQuery(allFlows, args.query, {
            domain: args.domain,
            detailLevel: args.detailLevel,
          });
          const flows = args.compact ? matchedFlows.map(toCompactFlow) : matchedFlows;
          return appJsonResult(
            { repoPath: canonical, overview, flows, stats },
            JSON.stringify({ repoPath: canonical, overview, flows, stats }, null, 2),
          );
        }

        case 'atlas_get_business_flow': {
          const args = GetBusinessFlowSchema.parse(rawArgs);
          const { canonical, currentCommit } = await resolveBusinessTarget(
            server,
            store,
            engine,
            args.repoPath,
            convId,
          );
          const result = await flowStore.getFlowsByIds(
            canonical,
            collectRequestedIds(args.flowId, args.flowIds),
            currentCommit,
          );
          return appJsonResult(
            result as unknown as Record<string, unknown>,
            JSON.stringify(result, null, 2),
          );
        }

        case 'atlas_ack_business_flows': {
          const args = AckBusinessFlowsSchema.parse(rawArgs);
          const { rootPath } = await resolveOpenTarget(
            server,
            store,
            args.repoPath,
            undefined,
            convId,
          );
          const canonical = await resolveRepoOrGroupRef(store, engine, rootPath);
          const currentCommit = await engine.getIndexedCommit(canonical);
          const result = await flowStore.acknowledgeFlows(canonical, args.flowIds, currentCommit);

          const cleanItems = result.acknowledged.filter((item) => !item.stillStale);
          const staleItems = result.acknowledged.filter((item) => item.stillStale);
          const summaryParts: string[] = [];
          if (cleanItems.length > 0) {
            summaryParts.push(
              `已为 ${cleanItems.length} 条业务路线刷新源码指纹并清除变更标记：${cleanItems
                .map((item) => `「${item.title}」(${item.hashedFileCount} 个文件)`)
                .join('、')}`,
            );
          }
          if (staleItems.length > 0) {
            summaryParts.push(
              `以下 ${staleItems.length} 条业务路线存在缺失锚定文件，仍保留变更标记，请改用 atlas_save_business_flow 更新代码锚点：${staleItems
                .map((item) => `「${item.title}」(缺失: ${item.missingFiles.join(', ')})`)
                .join('；')}`,
            );
          }
          if (result.notFoundIds.length > 0) {
            summaryParts.push(`未找到以下业务路线 ID：${result.notFoundIds.join(', ')}`);
          }
          const summary = summaryParts.join('；') || '未匹配到需要刷新指纹的业务路线。';

          return appJsonResult(result as unknown as Record<string, unknown>, summary);
        }

        // -------------------- App-Only 文件工作台工具 --------------------
        case 'app_get_state': {
          EmptySchema.parse(rawArgs);
          const { rootPath, activeWorkspaces, activeGroup } = await resolveOpenTarget(
            server,
            store,
            undefined,
            undefined,
            convId,
          );
          const state = await store.load();
          const shouldPersist =
            state.lastRoot !== rootPath &&
            (Boolean(activeGroup) || activeWorkspaces.includes(rootPath) || rootPath !== os.homedir());
          const nextState = shouldPersist ? await store.recordRoot(rootPath) : state;
          const resolvedActiveGroup =
            activeGroup ??
            (isGroupRef(rootPath)
              ? (nextState.workspaceGroups.find((g) => buildGroupRef(g.id) === rootPath) ?? undefined)
              : undefined);
          const payload: OpenWorkspaceResult = {
            rootPath,
            activeWorkspaces,
            recentRoots: nextState.recentRoots,
            workspaceGroups: nextState.workspaceGroups,
            ...(resolvedActiveGroup ? { activeGroup: resolvedActiveGroup } : {}),
            mdViewMode: nextState.mdViewMode,
            showIgnored: nextState.showIgnored,
          };
          return appJsonResult(payload as unknown as Record<string, unknown>);
        }

        case 'app_set_root': {
          const args = SetRootSchema.parse(rawArgs);
          const matchedGroup = await store.findGroupByRefOrName(args.rootPath);
          const rootPath = matchedGroup
            ? buildGroupRef(matchedGroup.id)
            : await resolveRootDir(args.rootPath);
          const [nextState, activeWorkspaces] = await Promise.all([
            store.recordRoot(rootPath),
            discoverActiveWorkspaces(server, store, convId),
          ]);
          const payload: OpenWorkspaceResult = {
            rootPath,
            activeWorkspaces,
            recentRoots: nextState.recentRoots,
            workspaceGroups: nextState.workspaceGroups,
            ...(matchedGroup ? { activeGroup: matchedGroup } : {}),
            mdViewMode: nextState.mdViewMode,
            showIgnored: nextState.showIgnored,
          };
          return appJsonResult(payload as unknown as Record<string, unknown>);
        }

        case 'app_pick_folders': {
          EmptySchema.parse(rawArgs);
          const result = await pickNativeFolders();
          return appJsonResult(result as unknown as Record<string, unknown>);
        }

        case 'app_save_workspace_group': {
          const args = SaveGroupSchema.parse(rawArgs);
          const group = await store.saveGroup(args);
          const state = await store.load();
          return appJsonResult({ group, workspaceGroups: state.workspaceGroups });
        }

        case 'app_delete_workspace_group': {
          const args = DeleteGroupSchema.parse(rawArgs);
          const { deleted, state } = await store.deleteGroup(args.groupId);
          if (args.deleteFlows) {
            const ref = isGroupRef(args.groupId)
              ? args.groupId.trim()
              : buildGroupRef(args.groupId);
            await flowStore.deleteAllForRepo(ref);
          }
          return appJsonResult({
            deleted,
            workspaceGroups: state.workspaceGroups,
            lastRoot: state.lastRoot,
            recentRoots: state.recentRoots,
          });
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
          const members = await resolveGroupMembersIfNeeded(store, args.rootPath);
          const entries = members
            ? await listDirForGroup(members, args.relPath, args.showIgnored)
            : await listDir(args.rootPath, args.relPath, args.showIgnored);
          return appJsonResult({ relPath: args.relPath, entries });
        }

        case 'app_search_files': {
          const args = SearchFilesSchema.parse(rawArgs);
          const members = await resolveGroupMembersIfNeeded(store, args.rootPath);
          const result = members
            ? await searchFilesForGroup(members, args.query, args.showIgnored, args.mode)
            : await searchFiles(args.rootPath, args.query, args.showIgnored, args.mode);
          return appJsonResult({ query: args.query, ...result });
        }

        case 'app_reveal_file': {
          const { rootPath, relPath } = ReadFileSchema.parse(rawArgs);
          const members = await resolveGroupMembersIfNeeded(store, rootPath);
          if (members) {
            await revealFileForGroup(members, relPath);
          } else {
            await revealFile(rootPath, relPath);
          }
          return appJsonResult({ ok: true });
        }

        case 'app_copy_path': {
          const { rootPath, relPath, format } = CopyPathSchema.parse(rawArgs);
          const members = await resolveGroupMembersIfNeeded(store, rootPath);
          if (members) {
            await copyEntryPathForGroup(members, relPath, format);
          } else {
            await copyEntryPath(rootPath, relPath, format);
          }
          return appJsonResult({ ok: true });
        }

        case 'app_read_file': {
          const args = ReadFileSchema.parse(rawArgs);
          const members = await resolveGroupMembersIfNeeded(store, args.rootPath);
          const file = members
            ? await readFileForGroup(members, args.relPath)
            : await readFileSafe(args.rootPath, args.relPath);
          return appJsonResult(file as unknown as Record<string, unknown>);
        }

        case 'app_write_file': {
          const args = WriteFileSchema.parse(rawArgs);
          const members = await resolveGroupMembersIfNeeded(store, args.rootPath);
          const result = members
            ? await writeFileForGroup(
                members,
                args.relPath,
                args.content,
                args.expectedHash,
                args.force,
              )
            : await writeFileSafe(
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
          const members = await resolveGroupMembersIfNeeded(store, args.rootPath);
          const result = members
            ? await statFileForGroup(members, args.relPath)
            : await statFileSafe(args.rootPath, args.relPath);
          return appJsonResult(result as unknown as Record<string, unknown>);
        }

        case 'app_fs_mutate': {
          const args = MutateFsSchema.parse(rawArgs);
          const members = await resolveGroupMembersIfNeeded(store, args.rootPath);
          const result = members
            ? await mutateFsForGroup(members, args.action, args.targetRelPath, args.newRelPath)
            : await mutateFs(args.rootPath, args.action, args.targetRelPath, args.newRelPath);
          return appJsonResult(result as unknown as Record<string, unknown>);
        }

        case 'app_save_exported_asset': {
          const args = SaveExportedAssetSchema.parse(rawArgs);
          if (args.destination === 'downloads' || args.destination === 'desktop') {
            const result = await saveExportedAsset('', {
              format: args.format,
              content: args.content,
              destination: args.destination,
              relPath: args.relPath,
              fileName: args.fileName,
            });
            return appJsonResult(result as unknown as Record<string, unknown>);
          }
          let targetRoot = args.rootPath?.trim();
          if (!targetRoot) {
            targetRoot = (await resolveOpenTarget(server, store, undefined, undefined, convId)).rootPath;
          } else if (!isGroupRef(targetRoot)) {
            const matchedGroup = await store.findGroupByRefOrName(targetRoot);
            if (matchedGroup) targetRoot = buildGroupRef(matchedGroup.id);
          }
          const members = await resolveGroupMembersIfNeeded(store, targetRoot);
          const result = members
            ? await saveExportedAssetForGroup(members, {
                format: args.format,
                content: args.content,
                destination: 'workspace',
                relPath: args.relPath,
                fileName: args.fileName,
              })
            : await saveExportedAsset(targetRoot, {
                format: args.format,
                content: args.content,
                destination: 'workspace',
                relPath: args.relPath,
                fileName: args.fileName,
              });
          return appJsonResult(result as unknown as Record<string, unknown>);
        }

        // -------------------- App-Only 图谱与业务路线工具 --------------------
        case 'app_list_projects': {
          const activeWorkspaces = await discoverActiveWorkspaces(server, store, convId);
          const projects = await engine.listProjects(activeWorkspaces);
          return appJsonResult({ projects, activeScanJobs: engine.listScanJobs() });
        }

        case 'app_scan_project': {
          const args = ScanProjectSchema.parse(rawArgs);
          const job = await engine.startScanJob(args.repoPath, args.force);
          await store.recordRoot(job.repoPath);
          return appJsonResult({ job });
        }

        case 'app_get_scan_job': {
          const args = JobIdSchema.parse(rawArgs);
          const job = engine.getScanJob(args.jobId);
          if (!job) throw new Error(`扫描任务不存在：${args.jobId}`);
          return appJsonResult({ job });
        }

        case 'app_cancel_scan_job': {
          const args = JobIdSchema.parse(rawArgs);
          const job = engine.cancelScanJob(args.jobId);
          if (!job) throw new Error(`扫描任务不存在：${args.jobId}`);
          return appJsonResult({ job });
        }

        case 'app_delete_project': {
          const args = DeleteProjectSchema.parse(rawArgs);
          const res = await engine.deleteProject(args.repoPath, args.mode);
          if (args.mode === 'all') {
            await store.removeRecent(res.repoPath);
          }
          const activeWorkspaces = await discoverActiveWorkspaces(server, store, convId);
          const projects = await engine.listProjects(activeWorkspaces);
          return appJsonResult({ ...res, projects });
        }

        case 'app_prune_missing_projects': {
          const res = await engine.pruneMissingProjects();
          const activeWorkspaces = await discoverActiveWorkspaces(server, store, convId);
          const projects = await engine.listProjects(activeWorkspaces);
          return appJsonResult({ ...res, projects });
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
            { includeTests: args.includeTests, maxDepth: args.maxDepth, viewMode: args.viewMode, deferImpact: args.deferImpact },
          );
          return appJsonResult(graph as unknown as Record<string, unknown>);
        }

        case 'app_get_symbol_impact': {
          const args = SymbolImpactSchema.parse(rawArgs);
          return appJsonResult(await engine.getSymbolImpact(
            args.repoPath, args.uid, args.name, args.includeTests, args.maxDepth,
          ));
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

        case 'app_list_business_flows': {
          const args = RepoPathRequiredSchema.parse(rawArgs);
          const canonical = await resolveRepoOrGroupRef(store, engine, args.repoPath);
          const currentCommit = await engine.getIndexedCommit(canonical);
          const [overview, flows] = await Promise.all([
            flowStore.getOverview(canonical),
            flowStore.listFlows(canonical, currentCommit),
          ]);
          return appJsonResult({
            repoPath: canonical,
            overview,
            flows,
            stats: summarizeFlowStats(flows),
          });
        }

        case 'app_save_business_flow': {
          const args = AppSaveBusinessFlowSchema.parse(rawArgs);
          const canonical = await resolveRepoOrGroupRef(store, engine, args.repoPath);
          const anchoredCommit = await engine.getIndexedCommit(canonical);
          const saved = await flowStore.saveFlow({
            id: args.id,
            repoPath: canonical,
            title: args.title,
            description: args.description,
            tags: args.tags,
            domainPath: args.domainPath,
            actor: args.actor,
            triggerKind: args.triggerKind,
            entryLabel: args.entryLabel,
            sourceKind: args.sourceKind,
            sourceRef: args.sourceRef,
            detailLevel: args.detailLevel,
            entryRefs: args.entryRefs,
            anchoredCommit,
            steps: args.steps,
            edges: args.edges,
          });
          return appJsonResult({ flow: saved });
        }

        case 'app_save_project_overview': {
          const args = SaveProjectOverviewSchema.extend({ repoPath: z.string().min(1) }).parse(
            rawArgs,
          );
          const canonical = await resolveRepoOrGroupRef(store, engine, args.repoPath);
          const overview = await flowStore.saveOverview(canonical, {
            summary: args.summary,
            problemSolved: args.problemSolved,
            actors: args.actors,
            modules: args.modules,
          });
          return appJsonResult({ overview });
        }

        case 'app_export_business_tree_md': {
          const args = RepoPathRequiredSchema.parse(rawArgs);
          const canonical = await resolveRepoOrGroupRef(store, engine, args.repoPath);
          const currentCommit = await engine.getIndexedCommit(canonical);
          const [overview, flows, journeys, grp] = await Promise.all([
            flowStore.getOverview(canonical),
            flowStore.listFlows(canonical, currentCommit),
            flowStore.listJourneys(canonical, currentCommit),
            isGroupRef(canonical) ? store.getGroup(canonical) : Promise.resolve(null),
          ]);
          const displayName = grp?.name || path.basename(canonical) || canonical;
          const markdown = flowStore.exportProjectTreeMarkdown(
            canonical,
            overview,
            flows,
            displayName,
            journeys,
          );
          return appJsonResult({ markdown, repoName: displayName });
        }

        case 'app_find_business_by_code': {
          const args = FindBusinessByCodeSchema.parse(rawArgs);
          const canonical = await resolveRepoOrGroupRef(store, engine, args.repoPath);
          const refs = await flowStore.findFlowsByCodeRef(canonical, {
            symbolUid: args.symbolUid,
            symbolName: args.symbolName,
            filePath: args.filePath,
          });
          return appJsonResult({ refs });
        }

        case 'app_delete_business_flow': {
          const args = FlowIdSchema.parse(rawArgs);
          const canonical = await resolveRepoOrGroupRef(store, engine, args.repoPath);
          const deleted = await flowStore.deleteFlow(canonical, args.flowId);
          return appJsonResult({ deleted });
        }

        case 'app_export_business_flow_md': {
          const args = FlowIdSchema.parse(rawArgs);
          const canonical = await resolveRepoOrGroupRef(store, engine, args.repoPath);
          const flow = await flowStore.getFlow(canonical, args.flowId);
          if (!flow) throw new Error(`未找到功能路线：${args.flowId}`);
          const markdown = flowStore.exportMarkdown(flow);
          return appJsonResult({ markdown, title: flow.title });
        }

        // -------------------- 跨角色泳道图「业务路线」工具处理 --------------------
        case 'atlas_list_business_journeys': {
          const args = ListBusinessJourneysSchema.parse(rawArgs);
          const { rootPath } = await resolveOpenTarget(
            server,
            store,
            args.repoPath,
            undefined,
            convId,
          );
          const canonical = await resolveRepoOrGroupRef(store, engine, rootPath);
          const currentCommit = await engine.getIndexedCommit(canonical);
          const allJourneys = await flowStore.listJourneys(canonical, currentCommit);
          const stats = summarizeJourneyStats(allJourneys);
          const matched = filterJourneysByQuery(allJourneys, args.query, {
            category: args.category,
          });
          const journeys = args.compact ? matched.map(toCompactJourney) : matched;
          return appJsonResult(
            { repoPath: canonical, journeys, stats },
            JSON.stringify({ repoPath: canonical, journeys, stats }, null, 2),
          );
        }

        case 'atlas_get_business_journey': {
          const args = GetBusinessJourneySchema.parse(rawArgs);
          const { canonical, currentCommit } = await resolveBusinessTarget(
            server,
            store,
            engine,
            args.repoPath,
            convId,
          );
          const result = await flowStore.getJourneysByIds(
            canonical,
            collectRequestedIds(args.journeyId, args.journeyIds),
            currentCommit,
            { includeLinkedFlows: args.includeLinkedFlows },
          );
          return appJsonResult(
            result as unknown as Record<string, unknown>,
            JSON.stringify(result, null, 2),
          );
        }

        case 'app_list_business_journeys': {
          const args = RepoPathRequiredSchema.parse(rawArgs);
          const canonical = await resolveRepoOrGroupRef(store, engine, args.repoPath);
          const currentCommit = await engine.getIndexedCommit(canonical);
          const journeys = await flowStore.listJourneys(canonical, currentCommit);
          return appJsonResult({
            repoPath: canonical,
            journeys,
            stats: summarizeJourneyStats(journeys),
          });
        }

        case 'atlas_save_business_journey': {
          const args = SaveBusinessJourneyBaseSchema.parse(rawArgs);
          const { rootPath } = await resolveOpenTarget(
            server,
            store,
            args.repoPath,
            undefined,
            convId,
          );
          const canonical = await resolveRepoOrGroupRef(store, engine, rootPath);
          const anchoredCommit = await engine.getIndexedCommit(canonical);
          const saved = await flowStore.saveJourney({
            ...args,
            repoPath: canonical,
            anchoredCommit,
          });
          const enriched = await flowStore.getJourney(canonical, saved.id, anchoredCommit);
          return appJsonResult(
            { journey: enriched ?? saved },
            `已保存业务路线「${saved.title}」（${saved.lanes.length} 条泳道，${saved.nodes.length} 个环节，id: ${saved.id}）。`,
          );
        }

        case 'app_save_business_journey': {
          const args = AppSaveBusinessJourneySchema.parse(rawArgs);
          const canonical = await resolveRepoOrGroupRef(store, engine, args.repoPath);
          const anchoredCommit = await engine.getIndexedCommit(canonical);
          const saved = await flowStore.saveJourney({
            ...args,
            repoPath: canonical,
            anchoredCommit,
          });
          const enriched = await flowStore.getJourney(canonical, saved.id, anchoredCommit);
          return appJsonResult({ journey: enriched ?? saved });
        }

        case 'atlas_save_business_journeys': {
          const args = SaveBusinessJourneysBatchSchema.parse(rawArgs);
          const { rootPath } = await resolveOpenTarget(
            server,
            store,
            args.repoPath,
            undefined,
            convId,
          );
          const canonical = await resolveRepoOrGroupRef(store, engine, rootPath);
          const anchoredCommit = await engine.getIndexedCommit(canonical);
          const result = await flowStore.saveJourneysBatch(
            canonical,
            args.journeys,
            anchoredCommit,
            { replaceExisting: args.replaceExisting },
          );
          const modeHint = args.replaceExisting ? '已替换原有路线并保存' : '已批量保存';
          const summary = `${modeHint} ${result.saved.length} 条整体业务路线（当前总计 ${result.stats.total} 条：主流程 ${result.stats.mainFlow}、实体生命周期 ${result.stats.entityLifecycle}、角色旅程 ${result.stats.roleJourney}）。`;
          return appJsonResult(result as unknown as Record<string, unknown>, summary);
        }

        case 'atlas_ack_business_journeys':
        case 'app_ack_business_journeys': {
          const args =
            name === 'app_ack_business_journeys'
              ? AckBusinessJourneysSchema.extend({ repoPath: z.string().min(1) }).parse(rawArgs)
              : AckBusinessJourneysSchema.parse(rawArgs);
          const targetRoot =
            args.repoPath?.trim() ||
            (await resolveOpenTarget(server, store, undefined, undefined, convId)).rootPath;
          const canonical = await resolveRepoOrGroupRef(store, engine, targetRoot);
          const currentCommit = await engine.getIndexedCommit(canonical);
          const result = await flowStore.acknowledgeJourneys(
            canonical,
            args.journeyIds,
            currentCommit,
          );
          const cleanItems = result.acknowledged.filter((item) => !item.stillStale);
          const stillStaleItems = result.acknowledged.filter((item) => item.stillStale);
          const parts: string[] = [];
          if (cleanItems.length > 0) {
            parts.push(
              `已刷新 ${cleanItems.length} 条业务路线指纹并清除变更标记：${cleanItems
                .map((i) => `「${i.title}」`)
                .join('、')}`,
            );
          }
          if (stillStaleItems.length > 0) {
            parts.push(
              `以下 ${stillStaleItems.length} 条业务路线仍存在缺失直挂文件或关联功能卡片尚未同步：${stillStaleItems
                .map((i) => `「${i.title}」`)
                .join('、')}`,
            );
          }
          if (result.notFoundIds.length > 0) {
            parts.push(`未找到业务路线 ID：${result.notFoundIds.join(', ')}`);
          }
          return appJsonResult(
            result as unknown as Record<string, unknown>,
            parts.join('；') || '未匹配到需要刷新的业务路线。',
          );
        }

        case 'app_delete_business_journey': {
          const args = JourneyIdSchema.parse(rawArgs);
          const canonical = await resolveRepoOrGroupRef(store, engine, args.repoPath);
          const deleted = await flowStore.deleteJourney(canonical, args.journeyId);
          return appJsonResult({ deleted });
        }

        case 'app_export_business_journey_md': {
          const args = JourneyIdSchema.parse(rawArgs);
          const canonical = await resolveRepoOrGroupRef(store, engine, args.repoPath);
          const currentCommit = await engine.getIndexedCommit(canonical);
          const [journey, flows] = await Promise.all([
            flowStore.getJourney(canonical, args.journeyId, currentCommit),
            flowStore.listFlows(canonical, currentCommit),
          ]);
          if (!journey) throw new Error(`未找到业务路线：${args.journeyId}`);
          const markdown = flowStore.exportJourneyMarkdown(journey, flows);
          return appJsonResult({ markdown, title: journey.title });
        }

        case 'app_get_atlas_revision': {
          const args = GetAtlasRevisionSchema.parse(rawArgs);
          const rootPath = args.repoPath?.trim()
            ? args.repoPath.trim()
            : (await resolveOpenTarget(server, store, undefined, undefined, convId)).rootPath;
          const canonical = await resolveRepoOrGroupRef(store, engine, rootPath);
          const revision = await flowStore.getRevision(canonical);
          return appJsonResult(revision as unknown as Record<string, unknown>);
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
