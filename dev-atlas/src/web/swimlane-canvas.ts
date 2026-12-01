import type {
  BusinessFlow,
  BusinessJourney,
  BusinessJourneyEdge,
  BusinessJourneyLane,
  BusinessJourneyLaneKind,
  BusinessJourneyNode,
  BusinessJourneyNodeKind,
} from '../shared/protocol.js';

/** 业务路线画布布局方向：横向整体流程（默认，无泳道分块） / 纵向整体流程 / 横向泳道 / 纵向泳道 */
export type SwimlaneLayout = 'flow-horizontal' | 'flow-vertical' | 'horizontal' | 'vertical';

interface NodePos {
  x: number;
  y: number;
  laneIdx: number;
  col: number;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const CARD_W = 228;
const CARD_H = 92;
const LANE_HEADER_W = 140;
const LANE_HEADER_H = 62;
const LANE_GAP = 10;
const H_COL_GAP = 64;
const V_ROW_GAP = 56;
// 整体无泳道流程图模式下的列/行间距与分支垂直间隔
const FLOW_COL_GAP = 72;
const FLOW_ROW_GAP = 64;
const FLOW_STACK_GAP = 24;
const CELL_PAD_X = 26;
const CELL_PAD_Y = 22;
const STACK_GAP = 16;
const PAD_X = 36;
const PAD_Y = 48;

const LANE_KIND_LABELS: Record<BusinessJourneyLaneKind, string> = {
  actor: '参与角色',
  frontend: '前端交互',
  backend: '后端服务',
  async: '后台异步',
  external: '外部系统',
  data: '数据存储',
};

const NODE_KIND_META: Record<BusinessJourneyNodeKind, { label: string; cls: string }> = {
  start: { label: '触发起点', cls: 'node-kind-start' },
  action: { label: '业务环节', cls: 'node-kind-action' },
  decision: { label: '判断分支', cls: 'node-kind-decision' },
  manual: { label: '人工操作', cls: 'node-kind-manual' },
  async: { label: '异步任务', cls: 'node-kind-async' },
  end: { label: '流程终点', cls: 'node-kind-end' },
  error: { label: '异常分支', cls: 'node-kind-error' },
};

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

/** 按中英文视觉宽度截断字符串，避免中文过早截断或英文溢出卡片边界 */
function clampDisplayText(text: string, maxUnits: number): string {
  if (!text) return '';
  let units = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    units += code <= 0x7f ? 0.56 : 1;
    if (units > maxUnits) {
      return `${text.slice(0, Math.max(1, i - 1))}…`;
    }
  }
  return text;
}

/**
 * 跨角色泳道图（Swimlane）纯 SVG 画布组件：
 * 1. 支持横向泳道（默认，自左向右推进）与纵向泳道（自上而下推进）一键切换；
 * 2. 内置带环检测拓扑分层与多分支动态堆叠扩展，即使存在审批驳回回环也绝不死循环或重叠卡片；
 * 3. 支持关联功能卡角标、变更/待确认告警提示、选中高亮直连上下游、滚轮缩放与拖拽平移。
 */
export class SwimlaneCanvas {
  private readonly host: HTMLElement;
  private readonly svg: SVGSVGElement;
  private readonly viewport: SVGGElement;
  private readonly laneLayer: SVGGElement;
  private readonly edgeLayer: SVGGElement;
  private readonly edgeLabelLayer: SVGGElement;
  private readonly nodeLayer: SVGGElement;

  private journey: BusinessJourney | null = null;
  private flowMap = new Map<string, BusinessFlow>();
  private layout: SwimlaneLayout = 'flow-horizontal';
  private selectedNodeId: string | null = null;
  private posMap = new Map<string, NodePos>();

  private scale = 1;
  private tx = 24;
  private ty = 24;
  private worldW = 900;
  private worldH = 520;

  private dragging = false;
  private dragMoved = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragStartTx = 0;
  private dragStartTy = 0;
  private userAdjusted = false;
  private focusAnimFrame = 0;
  private resizeObserver?: ResizeObserver;

  private readonly onSelectNode: (node: BusinessJourneyNode | null) => void;
  private readonly onDoubleClickNode?: (node: BusinessJourneyNode) => void;
  private readonly onContextMenuNode?: (node: BusinessJourneyNode, event: MouseEvent) => void;

  constructor(
    host: HTMLElement,
    callbacks: {
      onSelectNode: (node: BusinessJourneyNode | null) => void;
      onDoubleClickNode?: (node: BusinessJourneyNode) => void;
      onContextMenuNode?: (node: BusinessJourneyNode, event: MouseEvent) => void;
    },
    initialLayout: SwimlaneLayout = 'flow-horizontal',
  ) {
    this.host = host;
    this.layout = initialLayout;
    this.onSelectNode = callbacks.onSelectNode;
    this.onDoubleClickNode = callbacks.onDoubleClickNode;
    this.onContextMenuNode = callbacks.onContextMenuNode;

    this.svg = svgEl('svg', { class: 'atlas-svg swim-svg' });
    const defs = svgEl('defs');
    defs.appendChild(this.createArrowMarker('swim-arrow', 'var(--edge-stroke, #94a3b8)'));
    defs.appendChild(this.createArrowMarker('swim-arrow-active', 'var(--edge-active, #2563eb)'));
    defs.appendChild(this.createArrowMarker('swim-arrow-error', '#ef4444'));
    defs.appendChild(this.createArrowMarker('swim-arrow-async', '#8b5cf6'));

    const shadowFilter = svgEl('filter', {
      id: 'swim-card-shadow',
      x: '-12%',
      y: '-12%',
      width: '124%',
      height: '132%',
    });
    shadowFilter.appendChild(
      svgEl('feDropShadow', {
        dx: 0,
        dy: 3,
        stdDeviation: 4,
        'flood-color': '#0f172a',
        'flood-opacity': '0.09',
      }),
    );
    defs.appendChild(shadowFilter);

    const glowFilter = svgEl('filter', {
      id: 'swim-card-glow',
      x: '-18%',
      y: '-18%',
      width: '136%',
      height: '144%',
    });
    glowFilter.appendChild(
      svgEl('feDropShadow', {
        dx: 0,
        dy: 5,
        stdDeviation: 7,
        'flood-color': '#2563eb',
        'flood-opacity': '0.26',
      }),
    );
    defs.appendChild(glowFilter);

    this.svg.appendChild(defs);

    this.viewport = svgEl('g', { class: 'swim-viewport' });
    this.laneLayer = svgEl('g', { class: 'swim-lanes' });
    this.edgeLayer = svgEl('g', { class: 'swim-edges' });
    this.edgeLabelLayer = svgEl('g', { class: 'swim-edge-labels' });
    this.nodeLayer = svgEl('g', { class: 'swim-nodes' });

    // 先画泳道底带，再画连线、标签与节点卡片，保证层次清晰不遮挡
    this.viewport.append(this.laneLayer, this.edgeLayer, this.edgeLabelLayer, this.nodeLayer);
    this.svg.appendChild(this.viewport);
    this.host.appendChild(this.svg);

    this.bindInteractions();

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (this.journey && this.journey.nodes.length > 0 && !this.userAdjusted) {
          this.fitView();
        }
      });
      this.resizeObserver.observe(this.host);
    }
  }

  /** 释放容器观察器与动画帧资源 */
  dispose(): void {
    this.cancelFocusAnimation();
    this.resizeObserver?.disconnect();
  }

  /** 中断正在进行的视口居中补间动画，避免与用户拖拽/缩放冲突 */
  private cancelFocusAnimation(): void {
    if (this.focusAnimFrame) {
      cancelAnimationFrame(this.focusAnimFrame);
      this.focusAnimFrame = 0;
    }
  }

  private createArrowMarker(id: string, fill: string): SVGMarkerElement {
    const marker = svgEl('marker', {
      id,
      viewBox: '0 0 10 10',
      refX: 8,
      refY: 5,
      markerWidth: 6,
      markerHeight: 6,
      orient: 'auto-start-reverse',
    });
    marker.appendChild(svgEl('path', { d: 'M 0 1.5 L 9 5 L 0 8.5 z', fill }));
    return marker;
  }

  private bindInteractions(): void {
    this.svg.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      const target = ev.target as Element | null;
      if (target?.closest('.swim-node')) return;
      this.cancelFocusAnimation();
      this.dragging = true;
      this.dragMoved = false;
      this.dragStartX = ev.clientX;
      this.dragStartY = ev.clientY;
      this.dragStartTx = this.tx;
      this.dragStartTy = this.ty;
      this.svg.setPointerCapture(ev.pointerId);
      this.svg.classList.add('is-dragging');
    });

    this.svg.addEventListener('pointermove', (ev) => {
      if (!this.dragging) return;
      const dx = ev.clientX - this.dragStartX;
      const dy = ev.clientY - this.dragStartY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        this.dragMoved = true;
        this.userAdjusted = true;
      }
      this.tx = this.dragStartTx + dx;
      this.ty = this.dragStartTy + dy;
      this.applyTransform();
    });

    const endDrag = (ev: PointerEvent) => {
      if (!this.dragging) return;
      this.dragging = false;
      this.svg.classList.remove('is-dragging');
      if (this.svg.hasPointerCapture(ev.pointerId)) {
        this.svg.releasePointerCapture(ev.pointerId);
      }
      if (!this.dragMoved && !(ev.target as Element | null)?.closest('.swim-node')) {
        this.selectNode(null, true);
      }
    };

    this.svg.addEventListener('pointerup', endDrag);
    this.svg.addEventListener('pointercancel', endDrag);

    this.svg.addEventListener(
      'wheel',
      (ev) => {
        ev.preventDefault();
        this.cancelFocusAnimation();
        this.userAdjusted = true;
        const rect = this.svg.getBoundingClientRect();
        const pointerX = ev.clientX - rect.left;
        const pointerY = ev.clientY - rect.top;
        const factor = ev.deltaY < 0 ? 1.12 : 0.89;
        const nextScale = Math.max(0.24, Math.min(2.2, this.scale * factor));
        const ratio = nextScale / this.scale;
        this.tx = pointerX - (pointerX - this.tx) * ratio;
        this.ty = pointerY - (pointerY - this.ty) * ratio;
        this.scale = nextScale;
        this.applyTransform();
      },
      { passive: false },
    );
  }

  /** 切换横向/纵向泳道排版并重绘 */
  setLayout(layout: SwimlaneLayout): void {
    if (this.layout === layout) return;
    this.layout = layout;
    if (this.journey) {
      this.render(this.journey, this.flowMap, this.selectedNodeId, false);
    }
  }

  getLayout(): SwimlaneLayout {
    return this.layout;
  }

  /** 渲染整条跨角色泳道图 */
  render(
    journey: BusinessJourney | null,
    flowMap?: Map<string, BusinessFlow>,
    preserveSelectionId?: string | null,
    preserveViewport = false,
  ): void {
    this.cancelFocusAnimation();
    this.journey = journey;
    if (flowMap) this.flowMap = flowMap;
    this.laneLayer.replaceChildren();
    this.edgeLayer.replaceChildren();
    this.edgeLabelLayer.replaceChildren();
    this.nodeLayer.replaceChildren();
    this.posMap.clear();

    if (!journey || journey.nodes.length === 0) {
      this.selectedNodeId = null;
      return;
    }

    // 1. 归一化泳道列表，确保所有节点都有有效归属泳道
    const lanes: BusinessJourneyLane[] = journey.lanes.map((l) => ({ ...l }));
    const laneIdxById = new Map<string, number>();
    lanes.forEach((l, idx) => laneIdxById.set(l.id, idx));
    for (const node of journey.nodes) {
      if (!laneIdxById.has(node.laneId)) {
        const idx = lanes.length;
        lanes.push({ id: node.laneId, label: node.laneId, kind: 'backend' });
        laneIdxById.set(node.laneId, idx);
      }
    }

    // 2. 带环检测的拓扑排序：识别回边，防止审批驳回或重试环路导致死循环
    const nodeIds = journey.nodes.map((n) => n.id);
    const nodeIndex = new Map<string, number>();
    nodeIds.forEach((id, idx) => nodeIndex.set(id, idx));

    const outEdges = new Map<string, BusinessJourneyEdge[]>();
    const inDeg = new Map<string, number>();
    nodeIds.forEach((id) => {
      outEdges.set(id, []);
      inDeg.set(id, 0);
    });
    for (const edge of journey.edges) {
      if (!nodeIndex.has(edge.from) || !nodeIndex.has(edge.to)) continue;
      outEdges.get(edge.from)!.push(edge);
      inDeg.set(edge.to, (inDeg.get(edge.to) ?? 0) + 1);
    }

    const visitState = new Map<string, 0 | 1 | 2>();
    nodeIds.forEach((id) => visitState.set(id, 0));
    const backEdges = new Set<BusinessJourneyEdge>();

    // 优先从入度为 0 的起点推进，再用迭代栈模拟 DFS 识别回边
    const orderedSeeds = [
      ...nodeIds.filter((id) => (inDeg.get(id) ?? 0) === 0),
      ...nodeIds.filter((id) => (inDeg.get(id) ?? 0) > 0),
    ];
    for (const seed of orderedSeeds) {
      if (visitState.get(seed) !== 0) continue;
      const stack: Array<{ id: string; nextIdx: number }> = [{ id: seed, nextIdx: 0 }];
      visitState.set(seed, 1);
      while (stack.length > 0) {
        const top = stack[stack.length - 1];
        const edges = outEdges.get(top.id) || [];
        if (top.nextIdx >= edges.length) {
          visitState.set(top.id, 2);
          stack.pop();
          continue;
        }
        const edge = edges[top.nextIdx];
        top.nextIdx += 1;
        const targetState = visitState.get(edge.to);
        if (targetState === 1) {
          backEdges.add(edge);
        } else if (targetState === 0) {
          visitState.set(edge.to, 1);
          stack.push({ id: edge.to, nextIdx: 0 });
        }
      }
    }

    // 3. 基于无环 DAG 边计算拓扑列序号 col
    const dagOut = new Map<string, string[]>();
    const dagInDeg = new Map<string, number>();
    nodeIds.forEach((id) => {
      dagOut.set(id, []);
      dagInDeg.set(id, 0);
    });
    for (const edge of journey.edges) {
      if (!nodeIndex.has(edge.from) || !nodeIndex.has(edge.to) || backEdges.has(edge)) continue;
      dagOut.get(edge.from)!.push(edge.to);
      dagInDeg.set(edge.to, (dagInDeg.get(edge.to) ?? 0) + 1);
    }

    const colMap = new Map<string, number>();
    nodeIds.forEach((id) => colMap.set(id, 0));
    const queue = nodeIds.filter((id) => (dagInDeg.get(id) ?? 0) === 0);
    let qHead = 0;
    while (qHead < queue.length) {
      const u = queue[qHead++];
      const uCol = colMap.get(u) ?? 0;
      for (const v of dagOut.get(u) || []) {
        if ((colMap.get(v) ?? 0) < uCol + 1) {
          colMap.set(v, uCol + 1);
        }
        const nextDeg = (dagInDeg.get(v) ?? 0) - 1;
        dagInDeg.set(v, nextDeg);
        if (nextDeg === 0) queue.push(v);
      }
    }

    let maxCol = 0;
    for (const c of colMap.values()) {
      if (c > maxCol) maxCol = c;
    }
    const numCols = maxCol + 1;

    const isFlowMode = this.layout === 'flow-horizontal' || this.layout === 'flow-vertical';
    const isHorizontalAxis =
      this.layout === 'horizontal' || this.layout === 'flow-horizontal';

    // 4. 根据当前视角布局计算节点坐标（整体流程图不画泳道底框，泳道图按泳道分组排布）
    if (isFlowMode) {
      // 构建无向回溯用入边映射，用于重心排序减少分支与汇合连线交叉
      const dagPreds = new Map<string, string[]>();
      nodeIds.forEach((id) => dagPreds.set(id, []));
      for (const edge of journey.edges) {
        if (!nodeIndex.has(edge.from) || !nodeIndex.has(edge.to) || backEdges.has(edge)) continue;
        dagPreds.get(edge.to)!.push(edge.from);
      }

      const colBuckets = Array.from({ length: numCols }, () => [] as BusinessJourneyNode[]);
      for (const node of journey.nodes) {
        const c = colMap.get(node.id) ?? 0;
        colBuckets[c].push(node);
      }

      // 按上一层前驱节点位置重心进行排序，缺失前驱时保持原始顺序兜底
      const orderInCol = new Map<string, number>();
      colBuckets[0]?.forEach((n, idx) => orderInCol.set(n.id, idx));
      for (let c = 1; c < numCols; c += 1) {
        const bucket = colBuckets[c];
        bucket.sort((a, b) => {
          const avgRank = (node: BusinessJourneyNode): number => {
            const preds = (dagPreds.get(node.id) || []).filter((pid) =>
              orderInCol.has(pid),
            );
            if (preds.length === 0) return nodeIndex.get(node.id) ?? 0;
            const sum = preds.reduce((acc, pid) => acc + (orderInCol.get(pid) ?? 0), 0);
            return sum / preds.length;
          };
          const diff = avgRank(a) - avgRank(b);
          if (Math.abs(diff) > 1e-6) return diff;
          return (nodeIndex.get(a.id) ?? 0) - (nodeIndex.get(b.id) ?? 0);
        });
        bucket.forEach((n, idx) => orderInCol.set(n.id, idx));
      }

      const maxStack = Math.max(1, ...colBuckets.map((b) => b.length));
      if (isHorizontalAxis) {
        const maxColH = maxStack * CARD_H + Math.max(0, maxStack - 1) * FLOW_STACK_GAP;
        colBuckets.forEach((bucket, c) => {
          const x = PAD_X + c * (CARD_W + FLOW_COL_GAP);
          const colH =
            bucket.length * CARD_H + Math.max(0, bucket.length - 1) * FLOW_STACK_GAP;
          const startY = PAD_Y + (maxColH - colH) / 2;
          bucket.forEach((node, idx) => {
            this.posMap.set(node.id, {
              x,
              y: startY + idx * (CARD_H + FLOW_STACK_GAP),
              laneIdx: laneIdxById.get(node.laneId) ?? 0,
              col: c,
            });
          });
        });
        this.worldW =
          PAD_X * 2 + numCols * CARD_W + Math.max(0, numCols - 1) * FLOW_COL_GAP;
        this.worldH = PAD_Y * 2 + maxColH;
      } else {
        const maxRowW = maxStack * CARD_W + Math.max(0, maxStack - 1) * FLOW_STACK_GAP;
        colBuckets.forEach((bucket, c) => {
          const y = PAD_Y + c * (CARD_H + FLOW_ROW_GAP);
          const rowW =
            bucket.length * CARD_W + Math.max(0, bucket.length - 1) * FLOW_STACK_GAP;
          const startX = PAD_X + (maxRowW - rowW) / 2;
          bucket.forEach((node, idx) => {
            this.posMap.set(node.id, {
              x: startX + idx * (CARD_W + FLOW_STACK_GAP),
              y,
              laneIdx: laneIdxById.get(node.laneId) ?? 0,
              col: c,
            });
          });
        });
        this.worldW = PAD_X * 2 + maxRowW;
        this.worldH =
          PAD_Y * 2 + numCols * CARD_H + Math.max(0, numCols - 1) * FLOW_ROW_GAP;
      }
    } else {
      const cellNodes = new Map<string, BusinessJourneyNode[]>();
      const laneNodeCounts = new Array<number>(lanes.length).fill(0);
      for (const node of journey.nodes) {
        const laneIdx = laneIdxById.get(node.laneId) ?? 0;
        const col = colMap.get(node.id) ?? 0;
        const key = `${laneIdx}:${col}`;
        const list = cellNodes.get(key) ?? [];
        list.push(node);
        cellNodes.set(key, list);
        laneNodeCounts[laneIdx] += 1;
      }

      const laneMaxStack = lanes.map((_, lIdx) => {
        let maxStack = 1;
        for (let c = 0; c < numCols; c += 1) {
          const len = cellNodes.get(`${lIdx}:${c}`)?.length ?? 0;
          if (len > maxStack) maxStack = len;
        }
        return maxStack;
      });

      if (isHorizontalAxis) {
        const laneHeights = laneMaxStack.map(
          (stack) => CELL_PAD_Y * 2 + stack * CARD_H + Math.max(0, stack - 1) * STACK_GAP,
        );
        const laneWidth =
          LANE_HEADER_W +
          CELL_PAD_X * 2 +
          numCols * CARD_W +
          Math.max(0, numCols - 1) * H_COL_GAP;

        let cursorY = PAD_Y;
        lanes.forEach((lane, lIdx) => {
          const lh = laneHeights[lIdx];
          this.drawHorizontalLane(lane, PAD_X, cursorY, laneWidth, lh, laneNodeCounts[lIdx]);
          for (let c = 0; c < numCols; c += 1) {
            const list = cellNodes.get(`${lIdx}:${c}`);
            if (!list || list.length === 0) continue;
            const groupH = list.length * CARD_H + (list.length - 1) * STACK_GAP;
            const startY = cursorY + (lh - groupH) / 2;
            const x = PAD_X + LANE_HEADER_W + CELL_PAD_X + c * (CARD_W + H_COL_GAP);
            list.forEach((node, idx) => {
              this.posMap.set(node.id, {
                x,
                y: startY + idx * (CARD_H + STACK_GAP),
                laneIdx: lIdx,
                col: c,
              });
            });
          }
          cursorY += lh + LANE_GAP;
        });

        this.worldW = PAD_X * 2 + laneWidth;
        this.worldH = cursorY - LANE_GAP + PAD_Y;
      } else {
        const laneWidths = laneMaxStack.map((stack) =>
          Math.max(
            CARD_W + CELL_PAD_X * 2,
            CELL_PAD_X * 2 + stack * CARD_W + Math.max(0, stack - 1) * STACK_GAP,
          ),
        );
        const laneHeight =
          LANE_HEADER_H +
          CELL_PAD_Y * 2 +
          numCols * CARD_H +
          Math.max(0, numCols - 1) * V_ROW_GAP;

        let cursorX = PAD_X;
        lanes.forEach((lane, lIdx) => {
          const lw = laneWidths[lIdx];
          this.drawVerticalLane(lane, cursorX, PAD_Y, lw, laneHeight, laneNodeCounts[lIdx]);
          for (let c = 0; c < numCols; c += 1) {
            const list = cellNodes.get(`${lIdx}:${c}`);
            if (!list || list.length === 0) continue;
            const groupW = list.length * CARD_W + (list.length - 1) * STACK_GAP;
            const startX = cursorX + (lw - groupW) / 2;
            const y = PAD_Y + LANE_HEADER_H + CELL_PAD_Y + c * (CARD_H + V_ROW_GAP);
            list.forEach((node, idx) => {
              this.posMap.set(node.id, {
                x: startX + idx * (CARD_W + STACK_GAP),
                y,
                laneIdx: lIdx,
                col: c,
              });
            });
          }
          cursorX += lw + LANE_GAP;
        });

        this.worldW = cursorX - LANE_GAP + PAD_X;
        this.worldH = PAD_Y * 2 + laneHeight;
      }
    }

    // 5. 绘制流转连线与端口统计
    const hasIncoming = new Set<string>();
    const hasOutgoing = new Set<string>();
    let loopArcIndex = 0;
    let maxLoopExpand = 0;

    for (const edge of journey.edges) {
      const fromPos = this.posMap.get(edge.from);
      const toPos = this.posMap.get(edge.to);
      if (!fromPos || !toPos) continue;
      hasOutgoing.add(edge.from);
      hasIncoming.add(edge.to);
      const isBack = toPos.col < fromPos.col || (toPos.col === fromPos.col && edge.from === edge.to);
      const loopOffset = isBack ? 34 + (loopArcIndex++ % 4) * 20 : 0;
      maxLoopExpand = Math.max(maxLoopExpand, loopOffset + 24);
      this.drawEdge(edge, fromPos, toPos, isBack, loopOffset, isHorizontalAxis);
    }

    if (maxLoopExpand > 0) {
      if (isHorizontalAxis) this.worldH += maxLoopExpand;
      else this.worldW += maxLoopExpand;
    }

    // 6. 绘制业务环节立体卡片
    const changedSet = new Set(journey.changedNodeIds || []);
    const laneLabelById = new Map(lanes.map((l) => [l.id, l.label]));
    journey.nodes.forEach((node, idx) => {
      const pos = this.posMap.get(node.id);
      if (!pos) return;
      const laneLabel = laneLabelById.get(node.laneId);
      const nonDefaultLaneLabel =
        lanes.length > 1 && laneLabel && laneLabel !== '核心流程' ? laneLabel : undefined;
      this.drawNode(
        node,
        pos,
        idx + 1,
        hasIncoming.has(node.id),
        hasOutgoing.has(node.id),
        changedSet.has(node.id),
        isFlowMode,
        isHorizontalAxis,
        nonDefaultLaneLabel,
      );
    });

    const validSelection =
      preserveSelectionId && journey.nodes.some((n) => n.id === preserveSelectionId)
        ? preserveSelectionId
        : null;
    this.selectNode(validSelection, false);

    if (!preserveViewport) {
      this.userAdjusted = false;
      this.fitView();
      requestAnimationFrame(() => {
        if (!this.userAdjusted) this.fitView();
      });
    } else {
      this.applyTransform();
    }
  }

  private drawHorizontalLane(
    lane: BusinessJourneyLane,
    x: number,
    y: number,
    w: number,
    h: number,
    nodeCount: number,
  ): void {
    const kindCls = `lane-kind-${lane.kind || 'backend'}`;
    const g = svgEl('g', {
      class: `swimlane-band ${kindCls}`,
      transform: `translate(${x}, ${y})`,
    });

    g.appendChild(
      svgEl('rect', {
        x: 0,
        y: 0,
        width: w,
        height: h,
        rx: 12,
        ry: 12,
        class: 'swimlane-bg',
      }),
    );

    g.appendChild(
      svgEl('rect', {
        x: 0,
        y: 0,
        width: LANE_HEADER_W,
        height: h,
        rx: 12,
        ry: 12,
        class: 'swimlane-header-bg',
      }),
    );

    // 泳道左侧语义色条
    g.appendChild(
      svgEl('rect', {
        x: 0,
        y: 8,
        width: 5,
        height: Math.max(16, h - 16),
        rx: 2.5,
        class: 'swimlane-stripe',
      }),
    );

    const title = svgEl('text', {
      x: 16,
      y: Math.max(28, h / 2 - 4),
      class: 'swimlane-title',
    });
    title.textContent = clampDisplayText(lane.label, 9.5);
    g.appendChild(title);

    const kindText = lane.kind ? LANE_KIND_LABELS[lane.kind] : '业务泳道';
    const meta = svgEl('text', {
      x: 16,
      y: Math.max(46, h / 2 + 15),
      class: 'swimlane-meta',
    });
    meta.textContent = `${kindText} · ${nodeCount}`;
    g.appendChild(meta);

    this.laneLayer.appendChild(g);
  }

  private drawVerticalLane(
    lane: BusinessJourneyLane,
    x: number,
    y: number,
    w: number,
    h: number,
    nodeCount: number,
  ): void {
    const kindCls = `lane-kind-${lane.kind || 'backend'}`;
    const g = svgEl('g', {
      class: `swimlane-band ${kindCls}`,
      transform: `translate(${x}, ${y})`,
    });

    g.appendChild(
      svgEl('rect', {
        x: 0,
        y: 0,
        width: w,
        height: h,
        rx: 12,
        ry: 12,
        class: 'swimlane-bg',
      }),
    );

    g.appendChild(
      svgEl('rect', {
        x: 0,
        y: 0,
        width: w,
        height: LANE_HEADER_H,
        rx: 12,
        ry: 12,
        class: 'swimlane-header-bg',
      }),
    );

    g.appendChild(
      svgEl('rect', {
        x: 12,
        y: 0,
        width: Math.max(24, w - 24),
        height: 5,
        rx: 2.5,
        class: 'swimlane-stripe',
      }),
    );

    const title = svgEl('text', {
      x: w / 2,
      y: 29,
      'text-anchor': 'middle',
      class: 'swimlane-title',
    });
    title.textContent = clampDisplayText(lane.label, 12);
    g.appendChild(title);

    const kindText = lane.kind ? LANE_KIND_LABELS[lane.kind] : '业务泳道';
    const meta = svgEl('text', {
      x: w / 2,
      y: 48,
      'text-anchor': 'middle',
      class: 'swimlane-meta',
    });
    meta.textContent = `${kindText} · ${nodeCount}`;
    g.appendChild(meta);

    this.laneLayer.appendChild(g);
  }

  private drawEdge(
    edge: BusinessJourneyEdge,
    fromPos: NodePos,
    toPos: NodePos,
    isBack: boolean,
    loopOffset: number,
    isHorizontalAxis: boolean,
  ): void {
    let d: string;
    let labelX: number;
    let labelY: number;

    if (isHorizontalAxis) {
      if (isBack) {
        const startX = fromPos.x + CARD_W / 2;
        const startY = fromPos.y + CARD_H;
        const endX = toPos.x + CARD_W / 2;
        const endY = toPos.y + CARD_H;
        const arcY = Math.max(startY, endY) + loopOffset;
        d = `M ${startX} ${startY} C ${startX} ${arcY}, ${endX} ${arcY}, ${endX} ${endY}`;
        labelX = (startX + endX) / 2;
        labelY = arcY - 10;
      } else if (fromPos.col === toPos.col && fromPos.y !== toPos.y) {
        const goingDown = toPos.y > fromPos.y;
        const startX = fromPos.x + CARD_W / 2;
        const startY = goingDown ? fromPos.y + CARD_H : fromPos.y;
        const endX = toPos.x + CARD_W / 2;
        const endY = goingDown ? toPos.y : toPos.y + CARD_H;
        const ctrl = Math.max(20, Math.abs(endY - startY) * 0.4);
        d = goingDown
          ? `M ${startX} ${startY} C ${startX} ${startY + ctrl}, ${endX} ${endY - ctrl}, ${endX} ${endY}`
          : `M ${startX} ${startY} C ${startX} ${startY - ctrl}, ${endX} ${endY + ctrl}, ${endX} ${endY}`;
        labelX = (startX + endX) / 2 + 12;
        labelY = (startY + endY) / 2;
      } else {
        const startX = fromPos.x + CARD_W;
        const startY = fromPos.y + CARD_H / 2;
        const endX = toPos.x;
        const endY = toPos.y + CARD_H / 2;
        const ctrl = Math.max(28, (endX - startX) * 0.45);
        d = `M ${startX} ${startY} C ${startX + ctrl} ${startY}, ${endX - ctrl} ${endY}, ${endX} ${endY}`;
        labelX = (startX + endX) / 2;
        labelY = (startY + endY) / 2;
      }
    } else if (isBack) {
      const startX = fromPos.x + CARD_W;
      const startY = fromPos.y + CARD_H / 2;
      const endX = toPos.x + CARD_W;
      const endY = toPos.y + CARD_H / 2;
      const arcX = Math.max(startX, endX) + loopOffset;
      d = `M ${startX} ${startY} C ${arcX} ${startY}, ${arcX} ${endY}, ${endX} ${endY}`;
      labelX = arcX - 10;
      labelY = (startY + endY) / 2;
    } else if (fromPos.col === toPos.col && fromPos.x !== toPos.x) {
      const goingRight = toPos.x > fromPos.x;
      const startX = goingRight ? fromPos.x + CARD_W : fromPos.x;
      const startY = fromPos.y + CARD_H / 2;
      const endX = goingRight ? toPos.x : toPos.x + CARD_W;
      const endY = toPos.y + CARD_H / 2;
      const ctrl = Math.max(20, Math.abs(endX - startX) * 0.4);
      d = goingRight
        ? `M ${startX} ${startY} C ${startX + ctrl} ${startY}, ${endX - ctrl} ${endY}, ${endX} ${endY}`
        : `M ${startX} ${startY} C ${startX - ctrl} ${startY}, ${endX + ctrl} ${endY}, ${endX} ${endY}`;
      labelX = (startX + endX) / 2;
      labelY = (startY + endY) / 2 - 10;
    } else {
      const startX = fromPos.x + CARD_W / 2;
      const startY = fromPos.y + CARD_H;
      const endX = toPos.x + CARD_W / 2;
      const endY = toPos.y;
      const ctrl = Math.max(24, (endY - startY) * 0.45);
      d = `M ${startX} ${startY} C ${startX} ${startY + ctrl}, ${endX} ${endY - ctrl}, ${endX} ${endY}`;
      labelX = (startX + endX) / 2;
      labelY = (startY + endY) / 2;
    }

    const kind = edge.kind || 'normal';
    const g = svgEl('g', {
      class: `swim-edge edge-kind-${kind}${isBack ? ' is-loop-edge' : ''}`,
      'data-from': edge.from,
      'data-to': edge.to,
      'data-kind': kind,
    });

    const markerId =
      kind === 'error'
        ? 'swim-arrow-error'
        : kind === 'async'
          ? 'swim-arrow-async'
          : 'swim-arrow';
    g.appendChild(
      svgEl('path', {
        d,
        class: 'swim-edge-path',
        'marker-end': `url(#${markerId})`,
      }),
    );

    if (edge.label) {
      const textStr = clampDisplayText(edge.label, 12);
      const pillW = Math.max(38, textStr.length * 10 + 14);
      const pillH = 18;
      this.edgeLabelLayer.appendChild(
        svgEl('rect', {
          x: labelX - pillW / 2,
          y: labelY - pillH / 2,
          width: pillW,
          height: pillH,
          rx: 9,
          ry: 9,
          class: `atlas-edge-pill swim-edge-pill edge-kind-${kind}`,
        }),
      );
      const text = svgEl('text', {
        x: labelX,
        y: labelY + 3.5,
        class: 'atlas-edge-label',
        'text-anchor': 'middle',
      });
      text.textContent = textStr;
      this.edgeLabelLayer.appendChild(text);
    }

    this.edgeLayer.appendChild(g);
  }

  private drawNode(
    node: BusinessJourneyNode,
    pos: NodePos,
    stepIndex: number,
    showInPort: boolean,
    showOutPort: boolean,
    isStale: boolean,
    isFlowMode: boolean,
    isHorizontalAxis: boolean,
    nonDefaultLaneLabel?: string,
  ): void {
    const kind = node.nodeKind || 'action';
    const kindMeta = NODE_KIND_META[kind] || NODE_KIND_META.action;
    const isUnconfirmed = node.confidence === 'unconfirmed';

    const g = svgEl('g', {
      class: `swim-node ${kindMeta.cls}${isStale ? ' is-stale-node' : ''}${isUnconfirmed ? ' is-unconfirmed-node' : ''}`,
      transform: `translate(${pos.x}, ${pos.y})`,
      'data-id': node.id,
    });

    g.appendChild(
      svgEl('rect', {
        x: 0,
        y: 0,
        width: CARD_W,
        height: CARD_H,
        rx: 12,
        ry: 12,
        class: 'swim-node-card',
        filter: 'url(#swim-card-shadow)',
      }),
    );

    // 顶部语义色条
    g.appendChild(
      svgEl('rect', {
        x: 10,
        y: 0,
        width: CARD_W - 20,
        height: 4,
        rx: 2,
        class: 'swim-node-stripe',
      }),
    );

    // 序号圆标
    g.appendChild(
      svgEl('circle', {
        cx: 22,
        cy: 23,
        r: 9.5,
        class: 'atlas-node-num-bg',
      }),
    );
    const numText = svgEl('text', {
      x: 22,
      y: 26.5,
      class: 'atlas-node-num-text',
      'text-anchor': 'middle',
    });
    numText.textContent = String(stepIndex);
    g.appendChild(numText);

    // 先计算右上角联动/告警角标，避免左上胶囊文字与角标相互遮挡
    const linkedCount = node.linkedFlowIds?.length ?? 0;
    const codeRefCount = node.codeRefs?.length ?? 0;
    let rightBadgeLabel = '';
    let rightBadgeCls = 'is-link';
    if (isStale) {
      rightBadgeLabel = '⚠ 变更';
      rightBadgeCls = 'is-warn';
    } else if (isUnconfirmed) {
      rightBadgeLabel = '⚠ 待确认';
      rightBadgeCls = 'is-warn';
    } else if (linkedCount > 0) {
      rightBadgeLabel = `🔗 ${linkedCount}功能`;
      rightBadgeCls = 'is-link';
    } else if (codeRefCount > 0) {
      rightBadgeLabel = '⌘ 源码';
      rightBadgeCls = 'is-code';
    } else if (kind === 'manual') {
      rightBadgeLabel = '人工';
      rightBadgeCls = 'is-manual';
    }

    const badgeWidth = rightBadgeLabel
      ? Math.max(38, rightBadgeLabel.length * 9.5 + 12)
      : 0;
    if (rightBadgeLabel) {
      const bx = CARD_W - badgeWidth - 10;
      const badgeG = svgEl('g', {
        class: `swim-node-badge ${rightBadgeCls}`,
        transform: `translate(${bx}, 14)`,
      });
      badgeG.appendChild(
        svgEl('rect', {
          x: 0,
          y: 0,
          width: badgeWidth,
          height: 18,
          rx: 5,
          class: 'swim-node-badge-bg',
        }),
      );
      const bt = svgEl('text', {
        x: badgeWidth / 2,
        y: 12.5,
        'text-anchor': 'middle',
        class: 'swim-node-badge-text',
      });
      bt.textContent = rightBadgeLabel;
      badgeG.appendChild(bt);
      g.appendChild(badgeG);
    }

    // 左上角胶囊：整体流程模式下优先显示所属阶段，其次显示角色泳道，最后回退为节点类型
    const rawPillText = isFlowMode
      ? node.stage?.trim() || nonDefaultLaneLabel || kindMeta.label
      : kindMeta.label;
    const pillMaxW = Math.max(46, CARD_W - 37 - (badgeWidth > 0 ? badgeWidth + 16 : 12));
    const pillMaxUnits = Math.max(3, Math.floor((pillMaxW - 12) / 10.5));
    const pillText = clampDisplayText(rawPillText, pillMaxUnits);
    const kindW = Math.min(pillMaxW, Math.max(46, pillText.length * 10.5 + 12));
    g.appendChild(
      svgEl('rect', {
        x: 37,
        y: 14,
        width: kindW,
        height: 18,
        rx: 9,
        class: 'atlas-node-pill',
      }),
    );
    const kindText = svgEl('text', {
      x: 37 + kindW / 2,
      y: 26.5,
      class: 'atlas-node-kind',
      'text-anchor': 'middle',
    });
    kindText.textContent = pillText;
    g.appendChild(kindText);

    // 节点标题
    const title = svgEl('text', {
      x: 14,
      y: 53,
      class: 'atlas-node-title',
    });
    title.textContent = clampDisplayText(node.title, 15.5);
    g.appendChild(title);

    // 底部副标题：优先展示状态跃迁；在无泳道图下若有额外角色信息则一并紧凑提示
    let subStr = '';
    if (node.stateChange) {
      subStr = `状态：${node.stateChange}`;
    } else {
      let baseText = '';
      if (linkedCount > 0 && node.linkedFlowIds?.[0]) {
        const firstFlow = this.flowMap.get(node.linkedFlowIds[0]);
        baseText = firstFlow ? `功能：${firstFlow.title}` : node.summary;
      } else {
        baseText = node.summary;
      }
      if (isFlowMode && node.stage?.trim() && nonDefaultLaneLabel) {
        subStr = `${nonDefaultLaneLabel} · ${baseText}`;
      } else {
        subStr = baseText;
      }
    }

    if (subStr) {
      const sub = svgEl('text', {
        x: 14,
        y: 74,
        class: node.stateChange ? 'swim-node-state' : 'swim-node-sub',
      });
      sub.textContent = clampDisplayText(subStr, 17);
      g.appendChild(sub);
    }

    // 连接端口小圆点（统一按主轴方向定位）
    if (showInPort) {
      const inCoords = isHorizontalAxis
        ? { cx: 0, cy: CARD_H / 2 }
        : { cx: CARD_W / 2, cy: 0 };
      g.appendChild(svgEl('circle', { ...inCoords, r: 4, class: 'atlas-node-port' }));
    }
    if (showOutPort) {
      const outCoords = isHorizontalAxis
        ? { cx: CARD_W, cy: CARD_H / 2 }
        : { cx: CARD_W / 2, cy: CARD_H };
      g.appendChild(svgEl('circle', { ...outCoords, r: 4, class: 'atlas-node-port' }));
    }

    g.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.selectNode(node.id, true);
    });

    g.addEventListener('dblclick', (ev) => {
      ev.stopPropagation();
      this.onDoubleClickNode?.(node);
    });

    g.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.selectNode(node.id, true);
      this.onContextMenuNode?.(node, ev);
    });

    this.nodeLayer.appendChild(g);
  }

  /** 选中泳道节点并高亮其直连入边/出边与上下游卡片 */
  selectNode(nodeId: string | null, emitCallback = true): void {
    this.selectedNodeId = nodeId;
    const connectedIds = new Set<string>();
    if (nodeId) connectedIds.add(nodeId);

    this.edgeLayer.querySelectorAll('.swim-edge').forEach((edgeEl) => {
      const from = edgeEl.getAttribute('data-from') || '';
      const to = edgeEl.getAttribute('data-to') || '';
      const kind = edgeEl.getAttribute('data-kind') || 'normal';
      const active = Boolean(nodeId && (from === nodeId || to === nodeId));
      edgeEl.classList.toggle('is-active', active);
      const pathEl = edgeEl.querySelector('.swim-edge-path');
      if (pathEl) {
        const marker =
          kind === 'error'
            ? 'swim-arrow-error'
            : kind === 'async'
              ? 'swim-arrow-async'
              : active
                ? 'swim-arrow-active'
                : 'swim-arrow';
        pathEl.setAttribute('marker-end', `url(#${marker})`);
      }
      if (active) {
        connectedIds.add(from);
        connectedIds.add(to);
      }
    });

    this.nodeLayer.querySelectorAll('.swim-node').forEach((nodeEl) => {
      const id = nodeEl.getAttribute('data-id') || '';
      const isSelected = id === nodeId;
      nodeEl.classList.toggle('is-selected', isSelected);
      nodeEl.classList.toggle('is-dimmed', Boolean(nodeId && !connectedIds.has(id)));
      const cardEl = nodeEl.querySelector('.swim-node-card');
      if (cardEl) {
        cardEl.setAttribute(
          'filter',
          isSelected ? 'url(#swim-card-glow)' : 'url(#swim-card-shadow)',
        );
      }
    });

    if (emitCallback) {
      const node = this.journey?.nodes.find((n) => n.id === nodeId) ?? null;
      this.onSelectNode(node);
    }
  }

  /** 按步进缩放泳道画布 */
  zoomBy(factor: number): void {
    this.cancelFocusAnimation();
    this.userAdjusted = true;
    const rect = this.svg.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const nextScale = Math.max(0.24, Math.min(2.2, this.scale * factor));
    const ratio = nextScale / this.scale;
    this.tx = cx - (cx - this.tx) * ratio;
    this.ty = cy - (cy - this.ty) * ratio;
    this.scale = nextScale;
    this.applyTransform();
  }

  /** 将整张泳道图自适应居中和缩放进可视区域 */
  fitView(): void {
    this.cancelFocusAnimation();
    const rect = this.svg.getBoundingClientRect();
    const viewW = Math.max(300, rect.width || this.host.clientWidth || 760);
    const viewH = Math.max(240, rect.height || this.host.clientHeight || 480);

    const topSafe = 32;
    const availW = Math.max(240, viewW - 40);
    const availH = Math.max(180, viewH - topSafe - 28);

    const scaleX = availW / Math.max(1, this.worldW);
    const scaleY = availH / Math.max(1, this.worldH);
    const fitScale = Math.min(scaleX, scaleY);
    // 放宽最小缩放比例至 0.28，确保长链条整体流程首次居中即可看全貌
    this.scale = Math.max(0.28, Math.min(1.02, fitScale));

    const contentW = this.worldW * this.scale;
    const contentH = this.worldH * this.scale;

    this.tx = contentW > availW ? 20 : (viewW - contentW) / 2;
    this.ty = contentH > availH ? topSafe : topSafe + Math.max(0, (availH - contentH) / 2);
    this.applyTransform();
  }

  /** 选中并高亮指定泳道节点，同时将其平滑居中到当前视口（支持减弱动态偏好即时定位） */
  focusNode(nodeId: string): void {
    const pos = this.posMap.get(nodeId);
    if (!pos) return;

    // 同步选中状态与上下游高亮，保证外部直调 focusNode 时状态一致
    if (this.selectedNodeId !== nodeId) {
      this.selectNode(nodeId, false);
    }

    const rect = this.svg.getBoundingClientRect();
    const viewW = Math.max(300, rect.width || this.host.clientWidth || 760);
    const viewH = Math.max(240, rect.height || this.host.clientHeight || 480);

    this.cancelFocusAnimation();
    this.userAdjusted = true;

    const targetScale = this.scale < 0.72 ? 0.88 : Math.min(1.5, this.scale);
    const targetCx = pos.x + CARD_W / 2;
    const targetCy = pos.y + CARD_H / 2;
    const targetTx = viewW / 2 - targetCx * targetScale;
    const targetTy = viewH / 2 - targetCy * targetScale;

    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const distance = Math.hypot(targetTx - this.tx, targetTy - this.ty);
    const scaleDelta = Math.abs(targetScale - this.scale);

    // 视图未完成排版测量、减弱动效或距离极近时直接落位重绘
    if (reducedMotion || rect.width === 0 || (distance < 2 && scaleDelta < 0.01)) {
      this.scale = targetScale;
      this.tx = targetTx;
      this.ty = targetTy;
      this.applyTransform();
      return;
    }

    const startScale = this.scale;
    const startCx = (viewW / 2 - this.tx) / startScale;
    const startCy = (viewH / 2 - this.ty) / startScale;
    const startTime = performance.now();
    const duration = 220;

    const step = (now: number) => {
      const t = Math.min(1, (now - startTime) / duration);
      // 沿世界坐标直线插值视口中心并应用 ease-out cubic，缩放平移同步不漂移
      const eased = 1 - Math.pow(1 - t, 3);
      const curScale = startScale + (targetScale - startScale) * eased;
      const curCx = startCx + (targetCx - startCx) * eased;
      const curCy = startCy + (targetCy - startCy) * eased;
      this.scale = curScale;
      this.tx = viewW / 2 - curCx * curScale;
      this.ty = viewH / 2 - curCy * curScale;
      this.applyTransform();
      if (t < 1) {
        this.focusAnimFrame = requestAnimationFrame(step);
      } else {
        this.focusAnimFrame = 0;
      }
    };

    this.focusAnimFrame = requestAnimationFrame(step);
  }

  private applyTransform(): void {
    this.viewport.setAttribute(
      'transform',
      `translate(${this.tx}, ${this.ty}) scale(${this.scale})`,
    );
  }
}
