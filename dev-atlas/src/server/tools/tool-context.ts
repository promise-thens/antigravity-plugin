import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { WorkspaceGroup } from '../../shared/protocol.js';
import type { EngineService } from '../engine-service.js';
import type { FlowStore } from '../flow-store.js';
import { resolveRootDir, resolveSafePath } from '../fs-service.js';
import type { StateStore } from '../state-store.js';
import {
  buildGroupRef,
  isGroupRef,
  type ResolvedGroupMember,
  resolveGroupMembers,
  resolveMemberAbsFile,
} from '../workspace-resolver.js';

/** Dev Atlas 单文件前端 UI 资源 URI */
export const APP_URI = 'ui://dev-atlas/app.html';
/** Dev Atlas MCP App 资源 MIME 类型 */
export const APP_MIME_TYPE = 'text/html;profile=mcp-app';
/** 仅向 MCP App 界面暴露、对对话模型隐藏的工具元数据标记 */
export const APP_ONLY_META = { ui: { visibility: ['app'] } };

/** 仅传必填 repoPath 的通用入参校验（供代码与业务工具域复用） */
export const RepoPathRequiredSchema = z.object({ repoPath: z.string().min(1) });

/** 各 MCP 工具域处理器共享的服务端上下文 */
export interface ToolContext {
  server: Server;
  store: StateStore;
  flowStore: FlowStore;
  engine: EngineService;
  convId: string;
}

/** 单个工具域模块的统一导出接口（供 server/index.ts 汇总注册与分发） */
export interface ToolDomain {
  tools: Tool[];
  handleTool: (name: string, rawArgs: unknown, ctx: ToolContext) => Promise<CallToolResult | null>;
}

/** 统一包装 MCP 工具的结构化 JSON 返回结果 */
export function appJsonResult(payload: Record<string, unknown>, textSummary?: string): CallToolResult {
  return {
    content: [{ type: 'text' as const, text: textSummary ?? JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

/** 从候选列表中挑选第一个真实存在且不属于插件自身目录的根目录（支持 group:<id> 组合） */
export async function pickFallbackRoot(store: StateStore, candidates: string[]): Promise<string> {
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

/**
 * 发现当前活跃的 Antigravity 项目工作区列表：
 * 1. 若请求携带 conversationId 且钩子记录了对应工作区，优先返回该对话所属项目；
 * 2. 若宿主客户端支持 MCP `roots/list`，读取实时工作区根目录；
 * 3. 叠加生命周期钩子写入的最近与已知工作区；
 * 4. 自动剔除插件自身安装目录。
 */
export async function discoverActiveWorkspaces(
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
export async function resolveOpenTarget(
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
export async function resolveGroupMembersIfNeeded(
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

/** 统一解析单仓路径或组合项目标识/名称，返回规范化的 group:<id> 或仓库路径 */
export async function resolveRepoOrGroupRef(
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
