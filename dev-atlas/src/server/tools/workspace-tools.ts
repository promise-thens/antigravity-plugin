import os from 'node:os';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { CodeBrowseMode, DevAtlasTab, OpenWorkspaceResult } from '../../shared/protocol.js';
import { resolveRootDir } from '../fs-service.js';
import { buildGroupRef, isGroupRef, pickNativeFolders } from '../workspace-resolver.js';
import {
  APP_ONLY_META,
  APP_URI,
  appJsonResult,
  discoverActiveWorkspaces,
  resolveOpenTarget,
  type ToolContext,
  type ToolDomain,
} from './tool-context.js';

// ============================================================================
// 工作区与项目管理工具入参 Zod 校验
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
const ScanProjectSchema = z.object({
  repoPath: z.string().min(1),
  force: z.boolean().optional().default(false),
});
const JobIdSchema = z.object({ jobId: z.string().min(1) });
const DeleteProjectSchema = z.object({
  repoPath: z.string().min(1),
  mode: z.enum(['index_only', 'all']),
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

// ============================================================================
// 工作区、组合项目与扫描任务工具定义清单
// ============================================================================

const WORKSPACE_TOOLS: Tool[] = [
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
];

// ============================================================================
// 工作区与项目管理工具路由分发
// ============================================================================

/** 处理工作区切换、组合项目、偏好设置与后台扫描任务管理类 MCP 工具调用 */
async function handleWorkspaceTool(name: string, rawArgs: unknown, ctx: ToolContext) {
  const { server, store, flowStore, engine, convId } = ctx;

  switch (name) {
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

    default:
      return null;
  }
}

/** 导出工作区与项目管理域模块 */
export const workspaceToolsDomain: ToolDomain = {
  tools: WORKSPACE_TOOLS,
  handleTool: handleWorkspaceTool,
};
