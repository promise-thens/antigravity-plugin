/**
 * Atlas 通用节点右键 AI 研究菜单控制器与轻量共享工具（atlas-context-menu.ts）
 * 职责：
 * 1. 管理代码图谱节点、步骤卡片、功能思维导图及业务大纲的右键上下文菜单；
 * 2. 负责研究视角菜单项装配、AI 研究提示词拼装、节点上下文附带与源码快捷跳转；
 * 3. 导出轻量 DOM 查询、Popover 定位、剪贴板写入与骨架深挖进度计算等纯工具函数，供同层子控制器单向复用。
 */

import type {
  BusinessFlow,
  GraphNodeData,
  GraphPayload,
  ProjectBusinessOverview,
} from '../shared/protocol.js';
import type { AppBridge } from './bridge.js';
import type { MindMapNode } from './mindmap-canvas.js';
import type { Reference } from './references.js';

/** 按 DOM ID 获取强类型元素，缺失时立即抛出明确错误便于排障 */
export function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`页面缺少必需元素 #${id}`);
  return node as T;
}

/** 判断功能路线是否仍处于待深挖骨架状态 */
export function isFlowOutline(flow: BusinessFlow): boolean {
  return flow.detailLevel === 'outline' || (!flow.detailLevel && flow.steps.length === 0);
}

/** 汇总功能路线列表的已深挖/待深挖进度与百分比 */
export function computeFlowProgress(flows: BusinessFlow[]): {
  total: number;
  detailed: number;
  outline: number;
  pct: number;
} {
  const total = flows.length;
  const outline = flows.filter(isFlowOutline).length;
  const detailed = total - outline;
  const pct = total > 0 ? Math.round((detailed / total) * 100) : 0;
  return { total, detailed, outline, pct };
}

/** 根据锚点定位信息定位并防止原生不支持 anchor-positioning 的弹出层溢出视口 */
export function positionPopoverNearTrigger(
  trigger: HTMLElement,
  popover: HTMLElement,
  alignEnd = false,
): void {
  const btnRect = trigger.getBoundingClientRect();
  const popRect = popover.getBoundingClientRect();
  const desiredLeft = alignEnd ? btnRect.right - popRect.width : btnRect.left;
  const left = Math.max(8, Math.min(desiredLeft, window.innerWidth - popRect.width - 8));
  let top = btnRect.bottom + 6;
  if (top + popRect.height > window.innerHeight - 8 && btnRect.top - popRect.height - 6 >= 8) {
    top = btnRect.top - popRect.height - 6;
  } else {
    top = Math.max(8, Math.min(top, window.innerHeight - popRect.height - 8));
  }
  popover.style.left = `${left}px`;
  popover.style.top = `${top}px`;
}

/** 将文本写入剪贴板并给出轻提示，失败时降级 execCommand 并返回是否成功 */
export async function copyTextToClipboard(
  text: string,
  toastMsg: string,
  showToast: (message: string, kind?: 'info' | 'success' | 'error') => void,
): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    showToast(toastMsg, 'success');
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const copied = document.execCommand('copy');
      ta.remove();
      if (copied) {
        showToast(toastMsg, 'success');
        return true;
      }
    } catch {
      // 受限沙箱禁用剪贴板时由调用方提示文件落盘替代方案
    }
    return false;
  }
}

/** 右键“研究此线”支持的分析视角 */
export type ResearchAngle = 'deep' | 'trace' | 'risk' | 'impact' | 'contract';

/** 各研究视角对应的展示标题与精细化提示词指令 */
export const RESEARCH_ANGLES: Record<ResearchAngle, { label: string; instruction: string }> = {
  deep: {
    label: '全面深度研究',
    instruction:
      '请围绕这条线展开全面深度研究：结合上下游源码与数据流，梳清触发入口、核心处理逻辑、持久化/副作用及返回结果，并总结关键设计与注意点。',
  },
  trace: {
    label: '追通完整实现链路',
    instruction:
      '请顺着这条线把完整源码调用链追通：从前端交互/接口入口（或事件触发）一路追到后端处理、内部函数调用与数据存储读写，标注关键文件路径、符号名称及参数流转。',
  },
  risk: {
    label: '排查边界与潜在隐患',
    instruction:
      '请重点排查这条线上的边界条件与潜在隐患：关注异常分支、空值与并发一致性、权限或参数校验遗漏、超时重试与失败兜底逻辑，并给出具体源码依据。',
  },
  impact: {
    label: '评估改动影响面',
    instruction:
      '请评估修改这条线会影响哪些上下游模块：列出直接与间接调用方、共享数据结构或接口契约、跨端配对及关联业务流程，并给出修改与回归验证建议。',
  },
  contract: {
    label: '核对字段与计算口径',
    instruction:
      '请重点核对这条线涉及的接口入参/出参字段、类型定义、状态枚举与关键计算/过滤口径，确认前后端或跨模块间是否存在命名差异、单位不一致或隐式默认值。',
  },
};

/** 通用节点右键菜单挂载的目标实体描述 */
export type AtlasContextTarget =
  | { source: 'biz-mindmap' | 'biz-outline'; node: MindMapNode }
  | { source: 'biz-outline-root' }
  | { source: 'biz-outline-domain'; domainPath: string }
  | { source: 'biz-outline-flow'; flow: BusinessFlow }
  | { source: 'code-graph' | 'code-stack'; node: GraphNodeData };

/** 右键菜单控制器向协调门面读取状态与触发动作的窄接口 */
export interface AtlasContextMenuHost {
  getActiveRepoPath: () => string;
  getCurrentCodeGraph: () => GraphPayload | null;
  getBusinessFlows: () => BusinessFlow[];
  getProjectOverview: () => ProjectBusinessOverview | null;
  flowsUnderDomain: (domainPath: string[]) => BusinessFlow[];
  dispatchDeepenTarget: (target: AtlasContextTarget) => Promise<void>;
  openExportModal: (title: string, markdown: string) => void;
  onOpenFileInEditor: (relPath: string, line?: number) => Promise<void>;
  onAttachReference: (item: Reference) => void;
  showToast: (message: string, kind?: 'info' | 'success' | 'error') => void;
}

/**
 * 通用节点右键 AI 研究菜单控制器：
 * 管理弹出定位、边界防裁切翻转、深挖快捷入口配置与多视角提示词拼装。
 */
export class AtlasContextMenuController {
  private readonly bridge: AppBridge;
  private readonly host: AtlasContextMenuHost;

  private readonly atlasContextMenu = el<HTMLDivElement>('atlas-context-menu');
  private readonly atlasCtxTitle = el<HTMLDivElement>('atlas-ctx-title');
  private readonly atlasCtxDeepen = el<HTMLButtonElement>('atlas-ctx-deepen');
  private readonly atlasCtxSepDeepen = el<HTMLHRElement>('atlas-ctx-sep-deepen');
  private readonly atlasCtxResearchWrap = el<HTMLDivElement>('atlas-ctx-research-wrap');
  private readonly atlasCtxSepExtra = el<HTMLHRElement>('atlas-ctx-sep-extra');
  private readonly atlasCtxOpenSource = el<HTMLButtonElement>('atlas-ctx-open-source');

  private activeContextTarget: AtlasContextTarget | null = null;

  private readonly onDocPointerDown: (ev: PointerEvent) => void;
  private readonly onDocKeyDown: (ev: KeyboardEvent) => void;
  private readonly onDocWheel: () => void;
  private readonly onWinResize: () => void;

  constructor(bridge: AppBridge, host: AtlasContextMenuHost) {
    this.bridge = bridge;
    this.host = host;

    this.onDocPointerDown = (ev: PointerEvent) => {
      if (this.atlasContextMenu.hidden) return;
      if (ev.target instanceof Node && this.atlasContextMenu.contains(ev.target)) return;
      this.hide();
    };
    this.onDocKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !this.atlasContextMenu.hidden) {
        this.hide();
      }
    };
    this.onDocWheel = () => this.hide();
    this.onWinResize = () => this.hide();

    this.bindEvents();
  }

  /** 绑定右键菜单按钮交互及全局自动收起监听 */
  private bindEvents(): void {
    this.atlasContextMenu.addEventListener('contextmenu', (ev) => ev.preventDefault());
    this.atlasContextMenu.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const btn = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>('button');
      if (!btn || !this.activeContextTarget) return;

      const angle = btn.dataset.researchAngle as ResearchAngle | undefined;
      const action = btn.dataset.action;
      const target = this.activeContextTarget;
      this.hide();

      if (angle && angle in RESEARCH_ANGLES) {
        void this.dispatchResearch(target, angle);
        return;
      }
      if (action === 'deepen-business') {
        void this.host.dispatchDeepenTarget(target);
        return;
      }
      if (action === 'research-default') {
        void this.dispatchResearch(target, 'deep');
        return;
      }
      if (action === 'attach') {
        this.host.onAttachReference(this.buildTargetContext(target));
        return;
      }
      if (action === 'copy') {
        void copyTextToClipboard(
          this.buildTargetContext(target).context,
          '已复制节点上下文',
          this.host.showToast,
        );
        return;
      }
      if (action === 'open-source') {
        const loc = this.getTargetSourceLocation(target);
        if (loc) {
          void this.host.onOpenFileInEditor(loc.filePath, loc.line);
        }
      }
    });

    document.addEventListener('pointerdown', this.onDocPointerDown);
    document.addEventListener('keydown', this.onDocKeyDown);
    document.addEventListener('wheel', this.onDocWheel, { passive: true });
    window.addEventListener('resize', this.onWinResize);
  }

  /** 卸载全局文档与窗口事件监听器 */
  dispose(): void {
    document.removeEventListener('pointerdown', this.onDocPointerDown);
    document.removeEventListener('keydown', this.onDocKeyDown);
    document.removeEventListener('wheel', this.onDocWheel);
    window.removeEventListener('resize', this.onWinResize);
  }

  /** 收起节点右键上下文菜单并清空暂存目标 */
  hide(): void {
    this.atlasContextMenu.hidden = true;
    this.atlasCtxResearchWrap.classList.remove('flip-left', 'flip-up');
    this.activeContextTarget = null;
  }

  /** 在鼠标坐标处弹出节点右键菜单，并按视口边界自动防遮挡及翻转子菜单 */
  open(target: AtlasContextTarget, ev: MouseEvent): void {
    this.activeContextTarget = target;
    this.atlasCtxTitle.textContent = this.formatContextTitle(target);

    this.configureDeepenMenuItem(target);

    const sourceLoc = this.getTargetSourceLocation(target);
    this.atlasCtxSepExtra.hidden = !sourceLoc;
    this.atlasCtxOpenSource.hidden = !sourceLoc;

    this.atlasCtxResearchWrap.classList.remove('flip-left', 'flip-up');
    this.atlasContextMenu.hidden = false;

    const rect = this.atlasContextMenu.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.max(8, Math.min(ev.clientX, vw - rect.width - 8));
    const top = Math.max(8, Math.min(ev.clientY, vh - rect.height - 8));
    this.atlasContextMenu.style.left = `${left}px`;
    this.atlasContextMenu.style.top = `${top}px`;

    // 靠近右缘或下缘时向左/向上翻转二级研究菜单，避免被右侧详情面板或视口裁切
    if (left + rect.width + 190 > vw) {
      this.atlasCtxResearchWrap.classList.add('flip-left');
    }
    if (top + rect.height + 160 > vh) {
      this.atlasCtxResearchWrap.classList.add('flip-up');
    }
  }

  /** 生成菜单顶部简短标题 */
  private formatContextTitle(target: AtlasContextTarget): string {
    switch (target.source) {
      case 'code-graph':
      case 'code-stack':
        return `代码节点 · ${target.node.label}`;
      case 'biz-outline-root':
        return '项目全貌 · 根节点';
      case 'biz-outline-domain':
        return `业务域 · ${target.domainPath}`;
      case 'biz-outline-flow':
        return `业务流程 · ${target.flow.title}`;
      case 'biz-mindmap':
      case 'biz-outline': {
        const prefix =
          target.node.kind === 'step'
            ? `步骤 ${(target.node.stepIndex ?? 0) + 1}`
            : target.node.kind === 'flow'
              ? '业务流程'
              : target.node.kind === 'domain'
                ? '业务域'
                : '项目全貌';
        return `${prefix} · ${target.node.title}`;
      }
    }
  }

  /** 提取节点直接关联的源码文件定位（用于快速跳转） */
  private getTargetSourceLocation(
    target: AtlasContextTarget,
  ): { filePath: string; line?: number } | null {
    if (target.source === 'code-graph' || target.source === 'code-stack') {
      return target.node.filePath
        ? { filePath: target.node.filePath, line: target.node.startLine }
        : null;
    }
    if (target.source === 'biz-outline-flow') {
      const ref =
        target.flow.steps.find((s) => s.codeRefs?.[0]?.filePath)?.codeRefs?.[0] ??
        target.flow.entryRefs?.[0];
      return ref ? { filePath: ref.filePath, line: ref.line } : null;
    }
    if (target.source === 'biz-mindmap' || target.source === 'biz-outline') {
      const stepRef = target.node.step?.codeRefs?.[0];
      if (stepRef) return { filePath: stepRef.filePath, line: stepRef.line };
      const flowRef =
        target.node.flow?.steps.find((s) => s.codeRefs?.[0]?.filePath)?.codeRefs?.[0] ??
        target.node.flow?.entryRefs?.[0];
      if (flowRef) return { filePath: flowRef.filePath, line: flowRef.line };
    }
    return null;
  }

  /** 根据右键目标动态决定是否展示「AI 补全/断点续挖」菜单项 */
  private configureDeepenMenuItem(target: AtlasContextTarget): void {
    let label = '';
    const businessFlows = this.host.getBusinessFlows();
    if (target.source === 'biz-outline-root') {
      const { outline } = computeFlowProgress(businessFlows);
      label = outline > 0 ? `🔁 断点续挖全仓 (${outline})` : '⛏️ AI 全仓补漏复查';
    } else if (target.source === 'biz-outline-domain') {
      const segs = target.domainPath.split('/').map((s) => s.trim()).filter(Boolean);
      const { outline } = computeFlowProgress(this.host.flowsUnderDomain(segs));
      label = outline > 0 ? `🔁 AI 续挖/补全本模块 (${outline})` : '⛏️ AI 补全/复查本模块';
    } else if (target.source === 'biz-outline-flow') {
      if (isFlowOutline(target.flow)) {
        label = '⛏️ AI 深挖此功能源码';
      }
    } else if (target.source === 'biz-mindmap' || target.source === 'biz-outline') {
      if (target.node.kind === 'root') {
        const { outline } = computeFlowProgress(businessFlows);
        label = outline > 0 ? `🔁 断点续挖全仓 (${outline})` : '⛏️ AI 全仓补漏复查';
      } else if (target.node.kind === 'domain') {
        const segs = target.node.domainPath || [target.node.title];
        const { outline } = computeFlowProgress(this.host.flowsUnderDomain(segs));
        label = outline > 0 ? `🔁 AI 续挖/补全本模块 (${outline})` : '⛏️ AI 补全/复查本模块';
      } else if (
        target.node.kind === 'flow' &&
        target.node.flow &&
        isFlowOutline(target.node.flow)
      ) {
        label = '⛏️ AI 深挖此功能源码';
      }
    }

    this.atlasCtxDeepen.hidden = !label;
    this.atlasCtxSepDeepen.hidden = !label;
    if (label) {
      this.atlasCtxDeepen.textContent = label;
    }
  }

  /** 格式化单个业务流程的完整步骤、公式口径与源码锚点文本 */
  private formatFlowContextLines(flow: BusinessFlow, highlightStepIndex?: number): string[] {
    const domain = flow.domainPath?.join('/') || '';
    const lines = [
      `流程名称：${flow.title} (id: ${flow.id})`,
      domain ? `所属业务域：${domain}` : '',
      flow.entryLabel ? `触发入口：${flow.entryLabel}` : '',
      flow.description ? `流程说明：${flow.description}` : '',
      flow.steps.length > 0 ? '流程步骤与源码锚点：' : '流程步骤：暂无记录',
    ].filter(Boolean);

    flow.steps.forEach((step, idx) => {
      const marker = highlightStepIndex === idx ? ' [当前右键焦点]' : '';
      const refs = (step.codeRefs || [])
        .map(
          (r) =>
            `${r.filePath}${r.line ? `:${r.line}` : ''}${r.symbolName ? ` (${r.symbolName})` : ''}`,
        )
        .join(', ');
      const extras = [
        step.summary ? ` — ${step.summary}` : '',
        step.formula ? `；公式：${step.formula}` : '',
        step.inputs?.length ? `；入参：${step.inputs.join('、')}` : '',
        step.outputs?.length ? `；出参：${step.outputs.join('、')}` : '',
      ].join('');
      lines.push(`  ${idx + 1}. ${step.title}${extras}${refs ? ` [${refs}]` : ''}${marker}`);
    });
    return lines;
  }

  /** 统一聚合某个业务域下属的所有流程并构建 Reference 上下文 */
  private buildDomainReference(
    domainPrefix: string,
    displayTitle: string,
    subtitle?: string,
  ): Reference {
    const activeRepoPath = this.host.getActiveRepoPath();
    const normalizedPrefix = domainPrefix.split(/\s*\/\s*/).join('/').trim();
    const related = this.host.getBusinessFlows().filter((f) => {
      const d = (f.domainPath || []).map((s) => s.trim()).join('/');
      return d === normalizedPrefix || d.startsWith(`${normalizedPrefix}/`);
    });
    const list = related
      .map(
        (f) => `- ${f.title} (${f.steps.length} 步)${f.entryLabel ? `｜入口：${f.entryLabel}` : ''}`,
      )
      .join('\n');
    return {
      label: `业务域: ${displayTitle}`,
      text: subtitle || `${related.length} 条相关流程`,
      context: [
        '[Dev Atlas 业务域参考]',
        `工作区：${activeRepoPath}`,
        `业务域路径：${normalizedPrefix}`,
        list ? `域内业务流程（共 ${related.length} 条）：\n${list}` : '该业务域下暂无具体流程',
      ].join('\n'),
    };
  }

  /** 将任意右键目标节点组装为标准 Reference 结构，用于附带对话、复制或发起研究 */
  private buildTargetContext(target: AtlasContextTarget): Reference {
    const activeRepoPath = this.host.getActiveRepoPath();
    const currentCodeGraph = this.host.getCurrentCodeGraph();
    const businessFlows = this.host.getBusinessFlows();
    const projectOverview = this.host.getProjectOverview();
    const wsLine = `工作区：${activeRepoPath}`;

    switch (target.source) {
      case 'code-graph':
      case 'code-stack': {
        const node = target.node;
        const loc = node.filePath
          ? `${node.filePath}${node.startLine ? `:${node.startLine}` : ''}`
          : '未知文件';
        const routeNodes = currentCodeGraph
          ? currentCodeGraph.nodes
              .map(
                (n, idx) =>
                  `  ${idx + 1}. ${n.label} (${n.kind || n.role})${n.filePath ? ` - ${n.filePath}${n.startLine ? `:${n.startLine}` : ''}` : ''}${n.id === node.id ? ' [当前焦点节点]' : ''}`,
              )
              .join('\n')
          : '';
        return {
          label: `节点: ${node.label}`,
          text: `${node.kind || node.role} · ${loc}`,
          context: [
            '[Dev Atlas 代码路线节点参考]',
            wsLine,
            currentCodeGraph
              ? `所属路线：${currentCodeGraph.title} (${currentCodeGraph.sourceKind}:${currentCodeGraph.sourceRef})`
              : '',
            `焦点节点：${node.label} (${node.kind || node.role})`,
            `源码位置：${loc}`,
            routeNodes ? `整条代码路线节点：\n${routeNodes}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        };
      }

      case 'biz-outline-root': {
        const domainSummary = businessFlows
          .map(
            (f) => `- [${f.domainPath?.join('/') || '未分组'}] ${f.title} (${f.steps.length} 步)`,
          )
          .join('\n');
        return {
          label: '业务全貌',
          text: `${businessFlows.length} 条业务流程`,
          context: [
            '[Dev Atlas 项目业务全貌参考]',
            wsLine,
            projectOverview?.summary ? `项目概览：${projectOverview.summary}` : '',
            domainSummary
              ? `已沉淀业务流程（共 ${businessFlows.length} 条）：\n${domainSummary}`
              : '暂无沉淀流程',
          ]
            .filter(Boolean)
            .join('\n'),
        };
      }

      case 'biz-outline-domain':
        return this.buildDomainReference(target.domainPath, target.domainPath);

      case 'biz-outline-flow':
        return {
          label: `流程: ${target.flow.title}`,
          text: `${target.flow.domainPath?.join('/') || '业务流程'} · ${target.flow.steps.length} 步`,
          context: [
            '[Dev Atlas 业务流程参考]',
            wsLine,
            ...this.formatFlowContextLines(target.flow),
          ].join('\n'),
        };

      case 'biz-mindmap':
      case 'biz-outline': {
        const mNode = target.node;
        if (mNode.kind === 'step' && mNode.flow) {
          return {
            label: `步骤: ${mNode.title}`,
            text: `${mNode.flow.title} · 第 ${(mNode.stepIndex ?? 0) + 1} 步`,
            context: [
              '[Dev Atlas 业务步骤与所属主线参考]',
              wsLine,
              `焦点节点：第 ${(mNode.stepIndex ?? 0) + 1} 步 - ${mNode.title}${mNode.isError ? '（异常/兜底分支）' : ''}`,
              ...this.formatFlowContextLines(mNode.flow, mNode.stepIndex),
            ].join('\n'),
          };
        }
        if (mNode.kind === 'flow' && mNode.flow) {
          return {
            label: `流程: ${mNode.flow.title}`,
            text: mNode.subtitle || `${mNode.flow.steps.length} 步`,
            context: [
              '[Dev Atlas 业务流程参考]',
              wsLine,
              ...this.formatFlowContextLines(mNode.flow),
            ].join('\n'),
          };
        }
        if (mNode.kind === 'domain') {
          return this.buildDomainReference(
            mNode.domainPath?.length ? mNode.domainPath.join('/') : mNode.title,
            mNode.title,
            mNode.subtitle,
          );
        }
        return this.buildTargetContext({ source: 'biz-outline-root' });
      }
    }
  }

  /** 按选定视角直接发送“研究此线”提示词，无对话通道时降级为复制并弹窗展示 */
  private async dispatchResearch(
    target: AtlasContextTarget,
    angle: ResearchAngle,
  ): Promise<void> {
    const meta = RESEARCH_ANGLES[angle];
    const ref = this.buildTargetContext(target);
    const prompt = [
      `[Dev Atlas 深度研究任务｜视角：${meta.label}]`,
      ref.context,
      '',
      `研究指令：${meta.instruction}`,
      '要求：请结合工作区实际源码核实每一处结论，附上对应的文件路径与关键符号名；如涉及多文件夹组合项目，请顺带串联跨端或跨库调用关系。',
    ].join('\n');

    if (this.bridge.canSendMessage()) {
      try {
        await this.bridge.sendMessage(prompt);
        this.host.showToast(`已发送「${meta.label}」研究指令给 AI`, 'success');
        return;
      } catch {
        // 发送失败时降级为剪贴板+弹窗兜底，避免丢掉构建好的研究上下文
      }
    }

    await copyTextToClipboard(
      prompt,
      '当前宿主不支持直接发送消息，已复制研究提示词',
      this.host.showToast,
    );
    this.host.openExportModal(`AI 深度研究提示词（${meta.label}）`, prompt);
  }
}
