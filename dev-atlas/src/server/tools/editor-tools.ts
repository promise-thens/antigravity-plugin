import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  copyEntryPath,
  copyEntryPathForGroup,
  listDir,
  listDirForGroup,
  mutateFs,
  mutateFsForGroup,
  readFileForGroup,
  readFileSafe,
  revealFile,
  revealFileForGroup,
  saveExportedAsset,
  saveExportedAssetForGroup,
  searchFiles,
  searchFilesForGroup,
  statFileForGroup,
  statFileSafe,
  writeFileForGroup,
  writeFileSafe,
} from '../fs-service.js';
import { buildGroupRef, isGroupRef } from '../workspace-resolver.js';
import {
  APP_ONLY_META,
  appJsonResult,
  resolveGroupMembersIfNeeded,
  resolveOpenTarget,
  type ToolContext,
  type ToolDomain,
} from './tool-context.js';

// ============================================================================
// 文件系统工作台与资源导出工具入参 Zod 校验
// ============================================================================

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
/** 画布导出 SVG / PNG 落盘工具的入参校验 */
const SaveExportedAssetSchema = z.object({
  rootPath: z.string().optional(),
  format: z.enum(['svg', 'png']),
  content: z.string().min(1, '导出内容不能为空'),
  destination: z.enum(['workspace', 'downloads', 'desktop']).optional().default('workspace'),
  relPath: z.string().optional(),
  fileName: z.string().optional(),
});

// ============================================================================
// 文件编辑、目录树、搜索与导出落盘工具定义清单（均仅 UI 内部调用）
// ============================================================================

const EDITOR_TOOLS: Tool[] = [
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
];

// ============================================================================
// 文件工作台与导出工具路由分发
// ============================================================================

/** 处理目录浏览、文件读写搜索变更及画布资源落盘等 MCP 工具调用 */
async function handleEditorTool(name: string, rawArgs: unknown, ctx: ToolContext) {
  const { server, store, convId } = ctx;

  switch (name) {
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

    default:
      return null;
  }
}

/** 导出文件工作台与资源导出域模块 */
export const editorToolsDomain: ToolDomain = {
  tools: EDITOR_TOOLS,
  handleTool: handleEditorTool,
};
