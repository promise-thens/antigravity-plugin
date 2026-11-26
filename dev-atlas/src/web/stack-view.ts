import type { GraphNodeData, GraphPayload } from '../shared/protocol.js';
import { renderInlinePreview } from './highlight.js';

/** 节点角色中文短徽章与语义样式类 */
function roleMeta(role: GraphNodeData['role'], kind?: string): { text: string; cls: string } {
  switch (role) {
    case 'entry':
      return { text: '入口', cls: 'role-entry' };
    case 'consumer':
      return { text: kind || '调用页面', cls: 'role-consumer' };
    case 'center':
      return { text: kind || '核心函数', cls: 'role-center' };
    case 'route':
      return { text: kind || 'API 端点', cls: 'role-route' };
    case 'handler':
      return { text: kind || 'Handler', cls: 'role-handler' };
    case 'terminal':
      return { text: kind === 'Process' ? '关联执行流' : '终点', cls: 'role-terminal' };
    case 'business_error':
      return { text: '异常分支', cls: 'role-error' };
    case 'business':
      return { text: kind || '业务步骤', cls: 'role-center' };
    default:
      return { text: kind || '步骤', cls: 'role-step' };
  }
}

/**
 * 调用栈步骤卡片视图：
 * 将调用路线渲染为高信息密度的立体卡片时间轴，每张卡片内置 2~3 行高亮核心源码预览，
 * 相邻步骤跨文件调用时自动插入「跨文件跳转」提示徽章，并与 SVG 画布共享同一选中态。
 */
export class StackView {
  private readonly host: HTMLElement;
  private graph: GraphPayload | null = null;
  private selectedNodeId: string | null = null;
  private readonly onSelectNode: (node: GraphNodeData | null) => void;
  private readonly onDoubleClickNode?: (node: GraphNodeData) => void;
  private readonly onContextMenuNode?: (node: GraphNodeData, event: MouseEvent) => void;

  constructor(
    host: HTMLElement,
    callbacks: {
      onSelectNode: (node: GraphNodeData | null) => void;
      onDoubleClickNode?: (node: GraphNodeData) => void;
      onContextMenuNode?: (node: GraphNodeData, event: MouseEvent) => void;
    },
  ) {
    this.host = host;
    this.onSelectNode = callbacks.onSelectNode;
    this.onDoubleClickNode = callbacks.onDoubleClickNode;
    this.onContextMenuNode = callbacks.onContextMenuNode;
  }

  /** 渲染路线步骤时间轴 */
  render(graph: GraphPayload | null, preserveSelectionId?: string | null): void {
    this.graph = graph;
    this.host.textContent = '';

    if (!graph || graph.nodes.length === 0) {
      this.selectedNodeId = null;
      return;
    }

    // 按拓扑 layer + 原始序号排序，确保从入口到终点顺序清晰
    const ordered = [...graph.nodes].sort((a, b) => {
      if (a.layer !== b.layer) return a.layer - b.layer;
      return (a.stepIndex ?? 0) - (b.stepIndex ?? 0);
    });

    const uniqueFiles = new Set(ordered.map((n) => n.filePath).filter(Boolean));
    let crossFileCount = 0;
    for (let i = 1; i < ordered.length; i += 1) {
      if (
        ordered[i].filePath &&
        ordered[i - 1].filePath &&
        ordered[i].filePath !== ordered[i - 1].filePath
      ) {
        crossFileCount += 1;
      }
    }

    const summaryBar = document.createElement('div');
    summaryBar.className = 'stack-summary-bar';
    summaryBar.textContent = `共 ${ordered.length} 个步骤 · 涉及 ${uniqueFiles.size} 个文件 · ${crossFileCount} 次跨文件调用`;
    this.host.appendChild(summaryBar);

    const timeline = document.createElement('div');
    timeline.className = 'stack-timeline';

    // 建立快速查找边的索引，用于在两张卡片之间显示调用边标签
    const findEdgeLabel = (fromId: string, toId: string): string => {
      const hit = graph.edges.find((e) => e.from === fromId && e.to === toId);
      return hit?.label || '';
    };

    ordered.forEach((node, idx) => {
      if (idx > 0) {
        const prev = ordered[idx - 1];
        const connector = document.createElement('div');
        connector.className = 'stack-connector';

        const lineEl = document.createElement('div');
        lineEl.className = 'stack-connector-line';
        connector.appendChild(lineEl);

        const edgeLabel = findEdgeLabel(prev.id, node.id);
        const isCrossFile =
          Boolean(prev.filePath && node.filePath && prev.filePath !== node.filePath);

        if (edgeLabel || isCrossFile) {
          const pillWrap = document.createElement('div');
          pillWrap.className = 'stack-connector-pills';
          if (edgeLabel) {
            const pill = document.createElement('span');
            pill.className = 'stack-edge-pill';
            pill.textContent = `↓ ${edgeLabel}`;
            pillWrap.appendChild(pill);
          }
          if (isCrossFile) {
            const crossPill = document.createElement('span');
            crossPill.className = 'stack-cross-pill';
            crossPill.textContent = '↗ 跨文件跳转';
            pillWrap.appendChild(crossPill);
          }
          connector.appendChild(pillWrap);
        }

        timeline.appendChild(connector);
      }

      const meta = roleMeta(node.role, node.kind);
      const card = document.createElement('article');
      card.className = `stack-card ${meta.cls}${node.isTestFile ? ' is-test-node' : ''}`;
      card.dataset.id = node.id;

      const head = document.createElement('div');
      head.className = 'stack-card-head';

      const leftHead = document.createElement('div');
      leftHead.className = 'stack-card-title-row';

      const numBadge = document.createElement('span');
      numBadge.className = 'stack-step-num';
      numBadge.textContent = String(node.stepIndex ?? idx + 1);

      const titleEl = document.createElement('span');
      titleEl.className = 'stack-card-title';
      titleEl.textContent = node.label;

      leftHead.append(numBadge, titleEl);

      const roleBadge = document.createElement('span');
      roleBadge.className = `stack-role-pill ${meta.cls}`;
      roleBadge.textContent = meta.text;

      head.append(leftHead, roleBadge);
      card.appendChild(head);

      const pathText = node.sublabel || node.filePath || '';
      if (pathText) {
        const pathEl = document.createElement('div');
        pathEl.className = 'stack-card-path';
        pathEl.textContent = pathText;
        card.appendChild(pathEl);
      }

      if (node.previewLines && node.previewLines.length > 0) {
        const previewBox = document.createElement('div');
        previewBox.className = 'stack-preview-box';
        renderInlinePreview(previewBox, node.previewLines);
        card.appendChild(previewBox);
      }

      card.addEventListener('click', () => {
        this.selectNode(node.id, true);
      });
      card.addEventListener('dblclick', () => {
        this.onDoubleClickNode?.(node);
      });
      // 绑定步骤卡片右键事件，先选中卡片再触发右键上下文菜单
      card.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        this.selectNode(node.id, true);
        this.onContextMenuNode?.(node, ev);
      });

      timeline.appendChild(card);
    });

    this.host.appendChild(timeline);

    const validSel =
      preserveSelectionId && graph.nodes.some((n) => n.id === preserveSelectionId)
        ? preserveSelectionId
        : (graph.nodes.find((n) => n.role === 'center')?.id ?? ordered[0].id);
    this.selectNode(validSel, false);
  }

  /** 同步高亮选中的步骤卡片 */
  selectNode(nodeId: string | null, emitCallback = true): void {
    this.selectedNodeId = nodeId;
    this.host.querySelectorAll<HTMLElement>('.stack-card').forEach((card) => {
      card.classList.toggle('is-selected', card.dataset.id === nodeId);
    });
    if (emitCallback) {
      const node = this.graph?.nodes.find((n) => n.id === nodeId) ?? null;
      this.onSelectNode(node);
    }
  }

  getSelectedNodeId(): string | null {
    return this.selectedNodeId;
  }
}
