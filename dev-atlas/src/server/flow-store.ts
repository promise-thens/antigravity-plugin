import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  BusinessFlow,
  BusinessFlowEdge,
  BusinessFlowStep,
  BusinessTriggerKind,
  LinkedBusinessFlowRef,
  ProjectBusinessOverview,
  ProjectModuleNote,
  StepConfidence,
} from '../shared/protocol.js';

/** 单个仓库对应的业务路线持久化文件结构 */
interface RepoFlowsDocument {
  repoPath: string;
  repoName: string;
  updatedAt: string;
  overview?: ProjectBusinessOverview;
  flows: BusinessFlow[];
}

/** 写入或更新业务路线时的入参 */
export interface SaveBusinessFlowInput {
  id?: string;
  repoPath: string;
  title: string;
  description: string;
  tags?: string[];
  domainPath?: string[];
  actor?: string;
  triggerKind?: BusinessTriggerKind;
  entryLabel?: string;
  sourceKind: 'process' | 'route' | 'symbol' | 'manual';
  sourceRef: string;
  anchoredCommit?: string;
  steps: BusinessFlowStep[];
  edges?: BusinessFlowEdge[];
}

const VALID_CONFIDENCES = new Set<StepConfidence>(['verified', 'inferred', 'unconfirmed']);

const TRIGGER_LABELS: Record<BusinessTriggerKind, string> = {
  ui_action: '界面操作',
  api: '接口调用',
  cron: '定时任务',
  event: '事件/消息',
  webhook: '外部回调',
  manual: '手工整理',
};

const CONFIDENCE_LABELS: Record<StepConfidence, string> = {
  verified: '✅ 源码实锤',
  inferred: '💡 合理推断',
  unconfirmed: '⚠️ 待确认',
};

/** 根据规范化路径生成稳定且短小的存储文件名 */
function hashRepoKey(repoPath: string): string {
  return createHash('sha256').update(path.resolve(repoPath)).digest('hex').slice(0, 16);
}

/** 转义 Mermaid 节点文案中的特殊字符，防止语法报错 */
function escapeMermaidText(text: string): string {
  return text.replace(/"/g, "'").replace(/[\r\n]+/g, ' ').trim();
}

/** 规范化相对文件路径用于宽松前缀/后缀对比 */
function normalizeRelFile(filePath: string | undefined): string {
  if (!filePath) return '';
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
}

/** 判断两个路径是否指向同一源码文件（支持短路径后缀匹配） */
function isSameSourceFile(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  return a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/** 业务树分组目录嵌套构建节点 */
interface ExportTreeGroup {
  children: Map<string, ExportTreeGroup>;
  flows: BusinessFlow[];
}

/**
 * 业务路线存储器（方案 A 零污染持久化）：
 * 1. 所有业务路线与项目业务概览保存在插件数据目录 `${PLUGIN_DATA}/flows/<repoKey>.json`，不写入用户代码仓库；
 * 2. 与底层 GitNexus 代码索引分离管理，清理代码索引时默认保留业务资产；
 * 3. 支持过期标脏检测、按代码符号反向反查受影响业务动作，以及导出单条或整仓业务树 Markdown 手册。
 */
export class FlowStore {
  private readonly flowsDir: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.flowsDir = path.join(dataDir, 'flows');
  }

  /** 读取指定仓库的业务路线文档；不存在时返回空集合 */
  private async readDoc(repoPath: string): Promise<RepoFlowsDocument> {
    const filePath = path.join(this.flowsDir, `${hashRepoKey(repoPath)}.json`);
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<RepoFlowsDocument>;
      const overview =
        parsed.overview && typeof parsed.overview.summary === 'string'
          ? parsed.overview
          : undefined;
      return {
        repoPath: typeof parsed.repoPath === 'string' ? parsed.repoPath : repoPath,
        repoName: typeof parsed.repoName === 'string' ? parsed.repoName : path.basename(repoPath),
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
        ...(overview ? { overview } : {}),
        flows: Array.isArray(parsed.flows) ? parsed.flows : [],
      };
    } catch {
      return {
        repoPath,
        repoName: path.basename(repoPath) || repoPath,
        updatedAt: '',
        flows: [],
      };
    }
  }

  /** 原子写入指定仓库的业务路线文档 */
  private writeDoc(repoPath: string, doc: RepoFlowsDocument): Promise<void> {
    const filePath = path.join(this.flowsDir, `${hashRepoKey(repoPath)}.json`);
    const run = this.writeQueue.then(async () => {
      await fs.mkdir(this.flowsDir, { recursive: true });
      const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
      await fs.writeFile(tmpPath, JSON.stringify(doc, null, 2), 'utf8');
      await fs.rename(tmpPath, filePath);
    });
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * 扫描所有已保存业务路线的仓库摘要，用于在“项目管理”中识别
   * “已删代码索引但仍保留业务路线”的历史项目。
   */
  async listStoredRepoSummaries(): Promise<
    Array<{ repoPath: string; repoName: string; count: number; updatedAt: string }>
  > {
    try {
      const files = await fs.readdir(this.flowsDir);
      const list: Array<{ repoPath: string; repoName: string; count: number; updatedAt: string }> =
        [];
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        try {
          const raw = await fs.readFile(path.join(this.flowsDir, file), 'utf8');
          const parsed = JSON.parse(raw) as Partial<RepoFlowsDocument>;
          const flowCount = Array.isArray(parsed.flows) ? parsed.flows.length : 0;
          if (typeof parsed.repoPath === 'string' && (flowCount > 0 || parsed.overview)) {
            list.push({
              repoPath: parsed.repoPath,
              repoName:
                typeof parsed.repoName === 'string'
                  ? parsed.repoName
                  : path.basename(parsed.repoPath),
              count: flowCount,
              updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
            });
          }
        } catch {
          continue;
        }
      }
      return list;
    } catch {
      return [];
    }
  }

  /** 读取项目的业务概览（帮助新人快速看懂“这项目是干嘛的”） */
  async getOverview(repoPath: string): Promise<ProjectBusinessOverview | null> {
    const doc = await this.readDoc(repoPath);
    return doc.overview ?? null;
  }

  /** 保存或更新项目的业务概览（完整保留已有业务路线列表） */
  async saveOverview(
    repoPath: string,
    input: Omit<ProjectBusinessOverview, 'updatedAt'>,
  ): Promise<ProjectBusinessOverview> {
    const now = new Date().toISOString();
    const doc = await this.readDoc(repoPath);

    const modules: ProjectModuleNote[] = Array.isArray(input.modules)
      ? input.modules
          .map((m) => ({
            name: m.name.trim(),
            path: m.path.trim(),
            role: m.role,
            ...(m.techStack?.trim() ? { techStack: m.techStack.trim() } : {}),
            summary: m.summary.trim(),
          }))
          .filter((m) => m.name || m.path || m.summary)
      : [];

    const overview: ProjectBusinessOverview = {
      summary: input.summary.trim(),
      problemSolved: input.problemSolved.trim(),
      actors: Array.isArray(input.actors)
        ? input.actors.map((a) => a.trim()).filter(Boolean)
        : [],
      modules,
      updatedAt: now,
    };

    await this.writeDoc(repoPath, {
      ...doc,
      repoPath,
      repoName: doc.repoName || path.basename(repoPath) || repoPath,
      updatedAt: now,
      overview,
    });

    return overview;
  }

  /**
   * 列出指定仓库的所有业务路线，并实时计算每条路线是否过期（stale）：
   * - 若锚定 commit 与当前最新索引 commit 不一致，标记可能过期；
   * - 若任意业务步骤锚定的源码文件已从磁盘删除，标记缺失文件过期。
   */
  async listFlows(repoPath: string, currentIndexedCommit?: string): Promise<BusinessFlow[]> {
    const doc = await this.readDoc(repoPath);
    const enriched: BusinessFlow[] = [];

    for (const flow of doc.flows) {
      const reasons: string[] = [];
      if (
        currentIndexedCommit &&
        flow.anchoredCommit &&
        flow.anchoredCommit !== currentIndexedCommit
      ) {
        reasons.push(
          `代码索引已更新（路线基于 ${flow.anchoredCommit.slice(0, 7)}，当前为 ${currentIndexedCommit.slice(0, 7)}）`,
        );
      }

      // 校验每个代码锚点文件是否仍存在（仅当项目目录在磁盘上存在时校验）
      const missingFiles: string[] = [];
      let repoExists = true;
      try {
        await fs.access(repoPath);
      } catch {
        repoExists = false;
      }

      if (repoExists) {
        const checkedFiles = new Set<string>();
        for (const step of flow.steps) {
          for (const ref of step.codeRefs || []) {
            if (!ref.filePath || checkedFiles.has(ref.filePath)) continue;
            checkedFiles.add(ref.filePath);
            const abs = path.isAbsolute(ref.filePath)
              ? ref.filePath
              : path.resolve(repoPath, ref.filePath);
            try {
              await fs.access(abs);
            } catch {
              missingFiles.push(ref.filePath);
            }
          }
        }
      }

      if (missingFiles.length > 0) {
        const preview = missingFiles.slice(0, 2).join('、');
        reasons.push(
          `锚定源码文件缺失：${preview}${missingFiles.length > 2 ? ` 等 ${missingFiles.length} 个` : ''}`,
        );
      }

      enriched.push({
        ...flow,
        stale: reasons.length > 0,
        ...(reasons.length > 0 ? { staleReason: reasons.join('；') } : {}),
      });
    }

    return enriched.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** 获取单条业务路线 */
  async getFlow(repoPath: string, flowId: string): Promise<BusinessFlow | null> {
    const doc = await this.readDoc(repoPath);
    return doc.flows.find((f) => f.id === flowId) ?? null;
  }

  /**
   * 按代码锚点反向查询“修改该函数会影响哪些业务动作”：
   * 支持按 `symbolUid` 精确命中，或按 `filePath + symbolName` 匹配（未传函数名时按文件匹配）。
   */
  async findFlowsByCodeRef(
    repoPath: string,
    query: { symbolUid?: string; symbolName?: string; filePath?: string },
  ): Promise<LinkedBusinessFlowRef[]> {
    const targetUid = query.symbolUid?.trim() || '';
    const targetName = query.symbolName?.trim().toLowerCase() || '';
    const targetFile = normalizeRelFile(query.filePath);
    if (!targetUid && !targetName && !targetFile) return [];

    const doc = await this.readDoc(repoPath);
    const hits: LinkedBusinessFlowRef[] = [];
    const seen = new Set<string>();

    for (const flow of doc.flows) {
      const domainPath =
        Array.isArray(flow.domainPath) && flow.domainPath.length > 0
          ? flow.domainPath
          : ['未分组业务'];

      for (const step of flow.steps) {
        let matched = false;
        for (const ref of step.codeRefs || []) {
          if (targetUid && ref.symbolUid && ref.symbolUid === targetUid) {
            matched = true;
            break;
          }
          const refFile = normalizeRelFile(ref.filePath);
          const refName = (ref.symbolName || '').trim().toLowerCase();
          if (targetFile && targetName) {
            if (isSameSourceFile(refFile, targetFile) && refName === targetName) {
              matched = true;
              break;
            }
          } else if (targetName && !targetFile) {
            if (refName === targetName) {
              matched = true;
              break;
            }
          } else if (targetFile && !targetName) {
            if (isSameSourceFile(refFile, targetFile)) {
              matched = true;
              break;
            }
          }
        }

        if (matched) {
          const key = `${flow.id}::${step.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({
            flowId: flow.id,
            title: flow.title,
            domainPath,
            stepId: step.id,
            stepTitle: step.title,
            ...(flow.triggerKind ? { triggerKind: flow.triggerKind } : {}),
          });
        }
      }
    }

    return hits;
  }

  /** 保存或更新一条业务路线；若未传 edges 则按步骤顺序自动串联 */
  async saveFlow(input: SaveBusinessFlowInput): Promise<BusinessFlow> {
    const now = new Date().toISOString();
    const doc = await this.readDoc(input.repoPath);
    const existing = input.id ? doc.flows.find((f) => f.id === input.id) : undefined;

    const normalizedSteps: BusinessFlowStep[] = input.steps.map((step, index) => {
      const confidence =
        step.confidence && VALID_CONFIDENCES.has(step.confidence) ? step.confidence : undefined;
      return {
        id: step.id?.trim() || `step-${index + 1}`,
        title: step.title.trim(),
        summary: step.summary.trim(),
        ...(step.lane?.trim() ? { lane: step.lane.trim() } : {}),
        ...(step.condition?.trim() ? { condition: step.condition.trim() } : {}),
        ...(step.isErrorPath ? { isErrorPath: true } : {}),
        ...(Array.isArray(step.collapsedNoise) && step.collapsedNoise.length > 0
          ? { collapsedNoise: step.collapsedNoise }
          : {}),
        ...(confidence ? { confidence } : {}),
        ...(step.evidenceNote?.trim() ? { evidenceNote: step.evidenceNote.trim() } : {}),
        codeRefs: Array.isArray(step.codeRefs) ? step.codeRefs : [],
      };
    });

    let edges: BusinessFlowEdge[] =
      Array.isArray(input.edges) && input.edges.length > 0
        ? input.edges
        : normalizedSteps.slice(0, -1).map((step, i) => ({
            from: step.id,
            to: normalizedSteps[i + 1].id,
            kind: normalizedSteps[i + 1].isErrorPath ? 'error' : 'normal',
          }));

    // 过滤掉指向不存在步骤 ID 的悬空边
    const validIds = new Set(normalizedSteps.map((s) => s.id));
    edges = edges.filter((e) => validIds.has(e.from) && validIds.has(e.to));

    const domainPath = Array.isArray(input.domainPath)
      ? input.domainPath.map((s) => s.trim()).filter(Boolean)
      : undefined;

    const saved: BusinessFlow = {
      id: existing?.id ?? (input.id?.trim() || randomUUID()),
      repoPath: input.repoPath,
      title: input.title.trim(),
      description: input.description.trim(),
      tags: Array.isArray(input.tags)
        ? input.tags.map((t) => t.trim()).filter(Boolean)
        : [],
      ...(domainPath && domainPath.length > 0 ? { domainPath } : {}),
      ...(input.actor?.trim() ? { actor: input.actor.trim() } : {}),
      ...(input.triggerKind ? { triggerKind: input.triggerKind } : {}),
      ...(input.entryLabel?.trim() ? { entryLabel: input.entryLabel.trim() } : {}),
      sourceKind: input.sourceKind,
      sourceRef: input.sourceRef,
      ...(input.anchoredCommit ? { anchoredCommit: input.anchoredCommit } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      steps: normalizedSteps,
      edges,
    };

    const nextFlows = existing
      ? doc.flows.map((item) => (item.id === saved.id ? saved : item))
      : [saved, ...doc.flows];

    await this.writeDoc(input.repoPath, {
      repoPath: input.repoPath,
      repoName: path.basename(input.repoPath) || input.repoPath,
      updatedAt: now,
      ...(doc.overview ? { overview: doc.overview } : {}),
      flows: nextFlows,
    });

    return saved;
  }

  /** 删除单条业务路线 */
  async deleteFlow(repoPath: string, flowId: string): Promise<boolean> {
    const doc = await this.readDoc(repoPath);
    const filtered = doc.flows.filter((f) => f.id !== flowId);
    if (filtered.length === doc.flows.length) return false;
    await this.writeDoc(repoPath, {
      ...doc,
      updatedAt: new Date().toISOString(),
      flows: filtered,
    });
    return true;
  }

  /** 彻底删除某项目下的全部业务路线文件（用于两档删除中的「彻底删除」） */
  async deleteAllForRepo(repoPath: string): Promise<void> {
    const filePath = path.join(this.flowsDir, `${hashRepoKey(repoPath)}.json`);
    const run = this.writeQueue.then(async () => {
      await fs.rm(filePath, { force: true });
    });
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    await run;
  }

  /** 将单条业务路线导出为结构化的 Markdown + Mermaid 文档 */
  exportMarkdown(flow: BusinessFlow): string {
    const metaLines: string[] = [
      `> 来源项目：\`${flow.repoPath}\`  `,
      ...(flow.domainPath?.length ? [`> 所属业务域：${flow.domainPath.join(' / ')}  `] : []),
      ...(flow.actor ? [`> 发起角色：${flow.actor}  `] : []),
      ...(flow.triggerKind ? [`> 触发方式：${TRIGGER_LABELS[flow.triggerKind]}  `] : []),
      ...(flow.entryLabel ? [`> 业务入口：${flow.entryLabel}  `] : []),
      `> 关联入口：\`${flow.sourceKind}:${flow.sourceRef}\`  `,
      ...(flow.anchoredCommit ? [`> 锚定提交：\`${flow.anchoredCommit.slice(0, 7)}\`  `] : []),
      `> 更新时间：${flow.updatedAt}`,
    ];

    const lines: string[] = [
      `# ${flow.title}`,
      '',
      ...metaLines,
      '',
      flow.description,
      '',
      '## 业务流程图（Mermaid）',
      '',
      '```mermaid',
      'flowchart LR',
    ];

    const idMap = new Map<string, string>();
    flow.steps.forEach((step, i) => {
      const safeId = `S${i + 1}`;
      idMap.set(step.id, safeId);
      const label = escapeMermaidText(
        step.lane ? `[${step.lane}] ${step.title}` : step.title,
      );
      lines.push(`  ${safeId}["${label}"]`);
    });

    for (const edge of flow.edges) {
      const fromId = idMap.get(edge.from);
      const toId = idMap.get(edge.to);
      if (!fromId || !toId) continue;
      const edgeLabel = edge.label ? `|"${escapeMermaidText(edge.label)}"|` : '';
      const arrow = edge.kind === 'error' ? '-.->' : '-->';
      lines.push(`  ${fromId} ${arrow}${edgeLabel} ${toId}`);
    }

    lines.push('```', '', '## 步骤详情、证据状态与代码锚点', '');
    lines.push('| 步骤 | 业务模块 | 业务规则与说明 | 证据状态 | 对应代码实现 |');
    lines.push('| --- | --- | --- | --- | --- |');

    for (const step of flow.steps) {
      const refs =
        step.codeRefs.length > 0
          ? step.codeRefs
              .map((r) => `\`${r.symbolName}\` (${r.filePath}${r.line ? `:${r.line}` : ''})`)
              .join('<br>')
          : '—';
      const summary = [
        step.summary,
        step.condition ? `条件：${step.condition}` : '',
        step.collapsedNoise?.length ? `已折叠噪音：${step.collapsedNoise.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('；');
      const confBadge = step.confidence ? CONFIDENCE_LABELS[step.confidence] : '—';
      const evidenceCell = [confBadge, step.evidenceNote || '']
        .filter((v) => v && v !== '—')
        .join('：') || confBadge;
      lines.push(
        `| **${step.title}** | ${step.lane || '—'} | ${summary.replace(/\|/g, '\\|')} | ${evidenceCell.replace(/\|/g, '\\|')} | ${refs} |`,
      );
    }

    lines.push('');
    return lines.join('\n');
  }

  /**
   * 导出整仓《项目业务逻辑树与新手上手手册》Markdown：
   * 适合新接手开发 B 或转全栈同学，按「项目是干嘛的 → 业务树全貌 → 各动作链路明细」一键带走阅读。
   */
  exportProjectTreeMarkdown(
    repoPath: string,
    overview: ProjectBusinessOverview | null,
    flows: BusinessFlow[],
  ): string {
    const repoName = path.basename(repoPath) || repoPath;
    const lines: string[] = [
      `# ${repoName} · 项目业务逻辑树与上手手册`,
      '',
      `> 项目路径：\`${repoPath}\`  `,
      `> 已沉淀业务动作：${flows.length} 条`,
      '',
      '## 1. 项目概览（解决什么问题）',
      '',
    ];

    if (overview) {
      lines.push(`- **一句话定位**：${overview.summary || '暂未填写'}`);
      lines.push(`- **解决的问题**：${overview.problemSolved || '暂未填写'}`);
      lines.push(
        `- **主要角色**：${overview.actors.length > 0 ? overview.actors.join('、') : '暂未填写'}`,
      );
      if (overview.modules.length > 0) {
        lines.push('', '### 前后端模块分工', '');
        lines.push('| 模块名称 | 目录路径 | 角色 | 技术栈 | 职责说明 |');
        lines.push('| --- | --- | --- | --- | --- |');
        for (const mod of overview.modules) {
          lines.push(
            `| ${mod.name.replace(/\|/g, '\\|')} | \`${mod.path}\` | ${mod.role} | ${mod.techStack || '—'} | ${mod.summary.replace(/\|/g, '\\|')} |`,
          );
        }
      }
    } else {
      lines.push('_尚未保存项目业务概览，可在 Dev Atlas「业务路线」中点击「AI 梳理项目业务」或手动补充。_');
    }

    lines.push('', '## 2. 完整业务逻辑树', '');

    if (flows.length === 0) {
      lines.push('_当前项目暂无已保存的业务动作卡片。_');
      return lines.join('\n');
    }

    // 按 domainPath 组装多级业务树
    const root: ExportTreeGroup = { children: new Map(), flows: [] };
    for (const flow of flows) {
      const segs =
        Array.isArray(flow.domainPath) && flow.domainPath.length > 0
          ? flow.domainPath
          : ['未分组业务'];
      let cursor = root;
      for (const seg of segs) {
        let next = cursor.children.get(seg);
        if (!next) {
          next = { children: new Map(), flows: [] };
          cursor.children.set(seg, next);
        }
        cursor = next;
      }
      cursor.flows.push(flow);
    }

    const walkTree = (node: ExportTreeGroup, depth: number) => {
      const indent = '  '.repeat(depth);
      for (const [groupName, child] of node.children.entries()) {
        lines.push(`${indent}- **${groupName}**`);
        walkTree(child, depth + 1);
      }
      for (const flow of node.flows) {
        const trig = flow.triggerKind ? `[${TRIGGER_LABELS[flow.triggerKind]}]` : '';
        const actor = flow.actor ? `（发起方：${flow.actor}）` : '';
        const unconfirmedCount = flow.steps.filter((s) => s.confidence === 'unconfirmed').length;
        const warn = unconfirmedCount > 0 ? ` · ⚠️ ${unconfirmedCount} 处待确认` : '';
        lines.push(`${indent}- ${trig} **${flow.title}**${actor} — ${flow.description}${warn}`);
      }
    };
    walkTree(root, 0);

    lines.push('', '## 3. 各业务动作规则与前后端代码链路', '');

    for (const flow of flows) {
      const domainStr = flow.domainPath?.length ? flow.domainPath.join(' / ') : '未分组业务';
      lines.push(`### ${domainStr} → ${flow.title}`);
      lines.push('');
      if (flow.actor || flow.triggerKind || flow.entryLabel) {
        const meta: string[] = [];
        if (flow.actor) meta.push(`发起人：${flow.actor}`);
        if (flow.triggerKind) meta.push(`触发：${TRIGGER_LABELS[flow.triggerKind]}`);
        if (flow.entryLabel) meta.push(`入口：${flow.entryLabel}`);
        lines.push(`- ${meta.join(' ｜ ')}`);
      }
      lines.push(`- 业务说明：${flow.description}`);
      lines.push('');
      lines.push('| 步骤 | 业务模块 | 说明与条件 | 证据状态 | 代码锚点 |');
      lines.push('| --- | --- | --- | --- | --- |');
      for (const step of flow.steps) {
        const refs =
          step.codeRefs.length > 0
            ? step.codeRefs
                .map((r) => `\`${r.symbolName}\` (${r.filePath}${r.line ? `:${r.line}` : ''})`)
                .join('<br>')
            : '—';
        const desc = [step.summary, step.condition ? `条件：${step.condition}` : '']
          .filter(Boolean)
          .join('；');
        const conf = step.confidence ? CONFIDENCE_LABELS[step.confidence] : '—';
        const evi = [conf, step.evidenceNote || ''].filter((v) => v && v !== '—').join('：') || conf;
        lines.push(
          `| **${step.title}** | ${step.lane || '—'} | ${desc.replace(/\|/g, '\\|')} | ${evi.replace(/\|/g, '\\|')} | ${refs} |`,
        );
      }
      lines.push('');
    }

    return lines.join('\n');
  }
}
