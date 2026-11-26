import type {
  BusinessFlowStep,
  GraphEdgeData,
  GraphNodeData,
  GraphPayload,
} from '../shared/protocol.js';

export type GraphLayoutDirection = 'vertical' | 'horizontal';

const NODE_W = 256;
const NODE_H = 86;
const H_COL_GAP = 86;
const H_ROW_GAP = 28;
const V_ROW_GAP = 72;
const V_COL_GAP = 36;
const PAD_X = 44;
const PAD_Y = 44;

const SVG_NS = 'http://www.w3.org/2000/svg';

/** 将超长文案按字符数截断，防止溢出立体节点卡片 */
function clampLabel(text: string, maxChars: number): string {
  if (!text) return '';
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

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

/** 节点角色对应的语义样式类与短徽章标签 */
function roleInfo(role: GraphNodeData['role'], kind?: string): { cls: string; badge: string } {
  switch (role) {
    case 'entry':
      return { cls: 'node-role-entry', badge: '入口' };
    case 'consumer':
      return { cls: 'node-role-consumer', badge: kind || '调用页面' };
    case 'center':
      return { cls: 'node-role-center', badge: kind || '核心函数' };
    case 'route':
      return { cls: 'node-role-route', badge: kind || 'API 端点' };
    case 'handler':
      return { cls: 'node-role-handler', badge: kind || 'Handler' };
    case 'terminal':
      return {
        cls: 'node-role-terminal',
        badge: kind === 'Process' ? '关联执行流' : '终点',
      };
    case 'business_error':
      return { cls: 'node-role-error', badge: '异常分支' };
    case 'business':
      return { cls: 'node-role-business', badge: kind || '业务步骤' };
    default:
      return { cls: 'node-role-step', badge: kind || '调用步骤' };
  }
}

/**
 * n8n / FigJam 风格立体卡片 SVG 画布：
 * 1. 原生支持纵向拓扑流（vertical，默认，信息完整不截断）与横向拓扑流（horizontal）一键切换；
 * 2. 每张立体卡片包含投影、语义色条、序号圆标、角色标签、两级文件路径与输入/输出端口圆点；
 * 3. 平滑贝塞尔连线锚定在端口圆点上，边标签采用胶囊底板，选中节点时高亮直连上下游与流动动效。
 */
export class GraphCanvas {
  private readonly host: HTMLElement;
  private readonly svg: SVGSVGElement;
  private readonly viewport: SVGGElement;
  private readonly edgeLayer: SVGGElement;
  private readonly edgeLabelLayer: SVGGElement;
  private readonly nodeLayer: SVGGElement;

  private graph: GraphPayload | null = null;
  private selectedNodeId: string | null = null;
  private layout: GraphLayoutDirection = 'vertical';
  private scale = 1;
  private tx = 24;
  private ty = 24;
  private worldW = 800;
  private worldH = 500;

  private dragging = false;
  private dragMoved = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragStartTx = 0;
  private dragStartTy = 0;
  private userAdjusted = false;
  private resizeObserver?: ResizeObserver;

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
    initialLayout: GraphLayoutDirection = 'vertical',
  ) {
    this.host = host;
    this.layout = initialLayout;
    this.onSelectNode = callbacks.onSelectNode;
    this.onDoubleClickNode = callbacks.onDoubleClickNode;
    this.onContextMenuNode = callbacks.onContextMenuNode;

    this.svg = svgEl('svg', { class: 'atlas-svg' });

    const defs = svgEl('defs');
    defs.appendChild(this.createArrowMarker('atlas-arrow', 'var(--atlas-edge, #94a3b8)'));
    defs.appendChild(this.createArrowMarker('atlas-arrow-active', 'var(--atlas-accent, #4f46e5)'));
    defs.appendChild(this.createArrowMarker('atlas-arrow-error', 'var(--atlas-danger, #e11d48)'));

    // 立体卡片柔和投影滤镜
    const shadowFilter = svgEl('filter', {
      id: 'atlas-card-shadow',
      x: '-12%',
      y: '-12%',
      width: '124%',
      height: '132%',
    });
    const feDrop = svgEl('feDropShadow', {
      dx: 0,
      dy: 3,
      stdDeviation: 4,
      'flood-color': '#0f172a',
      'flood-opacity': '0.09',
    });
    shadowFilter.appendChild(feDrop);
    defs.appendChild(shadowFilter);

    // 选中卡片光晕滤镜
    const glowFilter = svgEl('filter', {
      id: 'atlas-card-glow',
      x: '-18%',
      y: '-18%',
      width: '136%',
      height: '144%',
    });
    const feGlow = svgEl('feDropShadow', {
      dx: 0,
      dy: 5,
      stdDeviation: 7,
      'flood-color': '#4f46e5',
      'flood-opacity': '0.24',
    });
    glowFilter.appendChild(feGlow);
    defs.appendChild(glowFilter);

    this.svg.appendChild(defs);

    this.viewport = svgEl('g', { class: 'atlas-viewport' });
    this.edgeLayer = svgEl('g', { class: 'atlas-edges' });
    // 所有边线先绘制，再绘制标签，避免后追加的连线盖住已有文字。
    this.edgeLabelLayer = svgEl('g', { class: 'atlas-edge-labels' });
    this.nodeLayer = svgEl('g', { class: 'atlas-nodes' });
    this.viewport.appendChild(this.edgeLayer);
    this.viewport.appendChild(this.edgeLabelLayer);
    this.viewport.appendChild(this.nodeLayer);
    this.svg.appendChild(this.viewport);
    this.host.appendChild(this.svg);

    this.bindInteractions();

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (this.graph && this.graph.nodes.length > 0 && !this.userAdjusted) {
          this.fitView();
        }
      });
      this.resizeObserver.observe(this.host);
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
      if (target?.closest('.atlas-node')) return;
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
      if (!this.dragMoved && !(ev.target as Element | null)?.closest('.atlas-node')) {
        this.selectNode(null);
      }
    };

    this.svg.addEventListener('pointerup', endDrag);
    this.svg.addEventListener('pointercancel', endDrag);

    this.svg.addEventListener(
      'wheel',
      (ev) => {
        ev.preventDefault();
        this.userAdjusted = true;
        const rect = this.svg.getBoundingClientRect();
        const pointerX = ev.clientX - rect.left;
        const pointerY = ev.clientY - rect.top;
        const factor = ev.deltaY < 0 ? 1.12 : 0.89;
        const nextScale = Math.max(0.28, Math.min(2.2, this.scale * factor));
        const ratio = nextScale / this.scale;
        this.tx = pointerX - (pointerX - this.tx) * ratio;
        this.ty = pointerY - (pointerY - this.ty) * ratio;
        this.scale = nextScale;
        this.applyTransform();
      },
      { passive: false },
    );
  }

  /** 切换纵向 / 横向布局方向并立即重排 */
  setLayout(layout: GraphLayoutDirection): void {
    if (this.layout === layout) return;
    this.layout = layout;
    if (this.graph) {
      this.render(this.graph, this.selectedNodeId);
    }
  }

  getLayout(): GraphLayoutDirection {
    return this.layout;
  }

  /** 渲染路线拓扑图并自适应居中 */
  render(graph: GraphPayload | null, preserveSelectionId?: string | null): void {
    this.graph = graph;
    this.edgeLayer.textContent = '';
    this.edgeLabelLayer.textContent = '';
    this.nodeLayer.textContent = '';

    if (!graph || graph.nodes.length === 0) {
      this.selectedNodeId = null;
      return;
    }

    const layerMap = new Map<number, GraphNodeData[]>();
    for (const node of graph.nodes) {
      const layer = Number.isFinite(node.layer) ? node.layer : 0;
      const bucket = layerMap.get(layer) ?? [];
      bucket.push(node);
      layerMap.set(layer, bucket);
    }

    const sortedLayers = Array.from(layerMap.keys()).sort((a, b) => a - b);
    const maxInLayer = Math.max(
      1,
      ...sortedLayers.map((layer) => layerMap.get(layer)?.length ?? 1),
    );
    const posMap = new Map<string, { x: number; y: number }>();

    if (this.layout === 'vertical') {
      const maxRowWidth = maxInLayer * NODE_W + (maxInLayer - 1) * V_COL_GAP;
      sortedLayers.forEach((layer, rowIdx) => {
        const rowNodes = layerMap.get(layer) ?? [];
        const rowWidth = rowNodes.length * NODE_W + (rowNodes.length - 1) * V_COL_GAP;
        const offsetX = PAD_X + (maxRowWidth - rowWidth) / 2;
        const y = PAD_Y + rowIdx * (NODE_H + V_ROW_GAP);
        rowNodes.forEach((node, colIdx) => {
          posMap.set(node.id, { x: offsetX + colIdx * (NODE_W + V_COL_GAP), y });
        });
      });
      this.worldW = PAD_X * 2 + maxRowWidth;
      this.worldH =
        PAD_Y * 2 + sortedLayers.length * NODE_H + Math.max(0, sortedLayers.length - 1) * V_ROW_GAP;
    } else {
      const maxColHeight = maxInLayer * NODE_H + (maxInLayer - 1) * H_ROW_GAP;
      sortedLayers.forEach((layer, colIdx) => {
        const colNodes = layerMap.get(layer) ?? [];
        const colHeight = colNodes.length * NODE_H + (colNodes.length - 1) * H_ROW_GAP;
        const offsetY = PAD_Y + (maxColHeight - colHeight) / 2;
        const x = PAD_X + colIdx * (NODE_W + H_COL_GAP);
        colNodes.forEach((node, rowIdx) => {
          posMap.set(node.id, { x, y: offsetY + rowIdx * (NODE_H + H_ROW_GAP) });
        });
      });
      this.worldW =
        PAD_X * 2 + sortedLayers.length * NODE_W + Math.max(0, sortedLayers.length - 1) * H_COL_GAP;
      this.worldH = PAD_Y * 2 + maxColHeight;
    }

    // 计算节点入度与出度，用于决定是否绘制顶部/左侧输入端口和底部/右侧输出端口
    const hasIncoming = new Set<string>();
    const hasOutgoing = new Set<string>();
    for (const edge of graph.edges) {
      if (posMap.has(edge.from) && posMap.has(edge.to)) {
        hasOutgoing.add(edge.from);
        hasIncoming.add(edge.to);
      }
    }

    // 执行流的主链居中；跨步调用沿卡片外侧绕行，区间不相交时可复用同一条走线空间。
    const lanes: Array<Array<[number, number]>> = [];
    const vertical = this.layout === 'vertical';
    const outerEdge = vertical ? this.worldW - PAD_X : this.worldH - PAD_Y;
    const laneGap = vertical ? 64 : 32;
    for (const edge of graph.edges) {
      const fromPos = posMap.get(edge.from);
      const toPos = posMap.get(edge.to);
      if (!fromPos || !toPos) continue;
      let sideLane: number | undefined;
      if (graph.sourceKind === 'process' && edge.kind === 'call') {
        const a = vertical ? fromPos.y : fromPos.x;
        const b = vertical ? toPos.y : toPos.x;
        const start = Math.min(a, b);
        const end = Math.max(a, b);
        let lane = lanes.findIndex(ranges => ranges.every(([lo, hi]) => end < lo || start > hi));
        if (lane < 0) lane = lanes.push([]) - 1;
        lanes[lane].push([start, end]);
        sideLane = outerEdge + (lane + 1) * laneGap;
      }
      this.drawEdge(edge, fromPos, toPos, sideLane);
    }
    // 将侧边连线计入画布范围，使“居中”也能容纳跨步调用。
    if (vertical) {
      this.worldW += lanes.length * laneGap;
    } else {
      this.worldH += lanes.length * laneGap;
    }

    graph.nodes.forEach((node, idx) => {
      const pos = posMap.get(node.id);
      if (!pos) return;
      this.drawNode(
        node,
        pos,
        node.stepIndex ?? idx + 1,
        hasIncoming.has(node.id),
        hasOutgoing.has(node.id),
      );
    });

    const validSelection =
      preserveSelectionId && graph.nodes.some((n) => n.id === preserveSelectionId)
        ? preserveSelectionId
        : (graph.nodes.find((n) => n.role === 'center')?.id ?? graph.nodes[0].id);

    this.userAdjusted = false;
    this.selectNode(validSelection, false);
    this.fitView();
    requestAnimationFrame(() => {
      if (!this.userAdjusted) this.fitView();
    });
  }

  private drawEdge(
    edge: GraphEdgeData,
    fromPos: { x: number; y: number },
    toPos: { x: number; y: number },
    sideLane?: number,
  ): void {
    let d: string;
    let labelX: number;
    let labelY: number;

    if (sideLane !== undefined) {
      // 从侧边出入卡片，折点在卡片外，箭头仍指向真实被调用节点。
      if (this.layout === 'vertical') {
        const fromY = fromPos.y + NODE_H / 2;
        const toY = toPos.y + NODE_H / 2;
        d = `M ${fromPos.x + NODE_W} ${fromY} H ${sideLane} V ${toY} H ${toPos.x + NODE_W}`;
        labelX = sideLane;
        labelY = (fromY + toY) / 2;
      } else {
        const fromX = fromPos.x + NODE_W / 2;
        const toX = toPos.x + NODE_W / 2;
        d = `M ${fromX} ${fromPos.y + NODE_H} V ${sideLane} H ${toX} V ${toPos.y + NODE_H}`;
        labelX = (fromX + toX) / 2;
        labelY = sideLane;
      }
    } else if (this.layout === 'vertical') {
      const startX = fromPos.x + NODE_W / 2;
      const startY = fromPos.y + NODE_H;
      const endX = toPos.x + NODE_W / 2;
      const endY = toPos.y;
      if (endY > startY + 6) {
        const ctrl = Math.max(26, (endY - startY) * 0.48);
        d = `M ${startX} ${startY} C ${startX} ${startY + ctrl}, ${endX} ${endY - ctrl}, ${endX} ${endY}`;
        labelX = (startX + endX) / 2;
        labelY = (startY + endY) / 2;
      } else {
        const arcX = Math.max(fromPos.x, toPos.x) + NODE_W + 40;
        d = `M ${fromPos.x + NODE_W} ${fromPos.y + NODE_H / 2} C ${arcX} ${fromPos.y + NODE_H / 2}, ${arcX} ${toPos.y + NODE_H / 2}, ${toPos.x + NODE_W} ${toPos.y + NODE_H / 2}`;
        labelX = arcX - 8;
        labelY = (fromPos.y + toPos.y + NODE_H) / 2;
      }
    } else {
      const startX = fromPos.x + NODE_W;
      const startY = fromPos.y + NODE_H / 2;
      const endX = toPos.x;
      const endY = toPos.y + NODE_H / 2;
      if (endX > startX + 8) {
        const ctrl = Math.max(32, (endX - startX) * 0.46);
        d = `M ${startX} ${startY} C ${startX + ctrl} ${startY}, ${endX - ctrl} ${endY}, ${endX} ${endY}`;
        labelX = (startX + endX) / 2;
        labelY = (startY + endY) / 2;
      } else {
        const arcY = Math.max(fromPos.y, toPos.y) + NODE_H + 36;
        d = `M ${fromPos.x + NODE_W / 2} ${fromPos.y + NODE_H} C ${fromPos.x + NODE_W / 2} ${arcY}, ${toPos.x + NODE_W / 2} ${arcY}, ${toPos.x + NODE_W / 2} ${toPos.y + NODE_H}`;
        labelX = (fromPos.x + toPos.x + NODE_W) / 2;
        labelY = arcY - 8;
      }
    }

    const g = svgEl('g', {
      class: `atlas-edge edge-kind-${edge.kind || 'normal'}`,
      'data-from': edge.from,
      'data-to': edge.to,
    });

    const markerId = edge.kind === 'error' ? 'atlas-arrow-error' : 'atlas-arrow';
    g.appendChild(
      svgEl('path', {
        d,
        class: 'atlas-edge-path',
        'marker-end': `url(#${markerId})`,
      }),
    );

    if (edge.label) {
      const textStr = clampLabel(edge.label, 16);
      const pillW = Math.max(38, textStr.length * 6.8 + 14);
      const pillH = 18;
      this.edgeLabelLayer.appendChild(
        svgEl('rect', {
          x: labelX - pillW / 2,
          y: labelY - pillH / 2,
          width: pillW,
          height: pillH,
          rx: 9,
          ry: 9,
          class: 'atlas-edge-pill',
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
    node: GraphNodeData,
    pos: { x: number; y: number },
    stepIndex: number,
    showInPort: boolean,
    showOutPort: boolean,
  ): void {
    const info = roleInfo(node.role, node.kind);
    const stepMeta = node.meta?.step as BusinessFlowStep | undefined;
    const isUnconfirmed = stepMeta?.confidence === 'unconfirmed';
    const g = svgEl('g', {
      class: `atlas-node ${info.cls}${node.isTestFile ? ' is-test-node' : ''}${isUnconfirmed ? ' is-unconfirmed-step' : ''}`,
      transform: `translate(${pos.x}, ${pos.y})`,
      'data-id': node.id,
    });

    // 立体卡片主体
    g.appendChild(
      svgEl('rect', {
        x: 0,
        y: 0,
        width: NODE_W,
        height: NODE_H,
        rx: 12,
        ry: 12,
        class: 'atlas-node-card',
        filter: 'url(#atlas-card-shadow)',
      }),
    );

    // 顶部细色条（3px 高圆角色带，FigJam / n8n 质感）
    g.appendChild(
      svgEl('rect', {
        x: 10,
        y: 0,
        width: NODE_W - 20,
        height: 4,
        rx: 2,
        class: 'atlas-node-stripe',
      }),
    );

    // 序号圆徽章
    g.appendChild(
      svgEl('circle', {
        cx: 23,
        cy: 24,
        r: 10,
        class: 'atlas-node-num-bg',
      }),
    );
    const numText = svgEl('text', {
      x: 23,
      y: 27.5,
      class: 'atlas-node-num-text',
      'text-anchor': 'middle',
    });
    numText.textContent = String(stepIndex);
    g.appendChild(numText);

    // 角色 Pill（待确认规则步骤附带明显文字提示，不依赖单一颜色）
    const rawBadge = isUnconfirmed ? `${info.badge} · ⚠待确认` : info.badge;
    const badgeStr = clampLabel(rawBadge, 18);
    const badgeW = Math.max(40, badgeStr.length * 7.5 + 14);
    g.appendChild(
      svgEl('rect', {
        x: 39,
        y: 14.5,
        width: badgeW,
        height: 18,
        rx: 9,
        class: 'atlas-node-pill',
      }),
    );
    const badgeText = svgEl('text', {
      x: 39 + badgeW / 2,
      y: 27,
      class: 'atlas-node-kind',
      'text-anchor': 'middle',
    });
    badgeText.textContent = badgeStr;
    g.appendChild(badgeText);

    // 核心函数/端点名称
    const title = svgEl('text', {
      x: 15,
      y: 52,
      class: 'atlas-node-title',
    });
    title.textContent = clampLabel(node.label, 24);
    g.appendChild(title);

    // 两级辨识路径 + 行号
    if (node.sublabel) {
      const sub = svgEl('text', {
        x: 15,
        y: 72,
        class: 'atlas-node-sub',
      });
      sub.textContent = clampLabel(node.sublabel, 33);
      g.appendChild(sub);
    }

    // n8n 风格连接端口圆点
    if (showInPort) {
      const inCoords =
        this.layout === 'vertical' ? { cx: NODE_W / 2, cy: 0 } : { cx: 0, cy: NODE_H / 2 };
      g.appendChild(svgEl('circle', { ...inCoords, r: 4.5, class: 'atlas-node-port' }));
    }
    if (showOutPort) {
      const outCoords =
        this.layout === 'vertical'
          ? { cx: NODE_W / 2, cy: NODE_H }
          : { cx: NODE_W, cy: NODE_H / 2 };
      g.appendChild(svgEl('circle', { ...outCoords, r: 4.5, class: 'atlas-node-port' }));
    }

    g.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.selectNode(node.id, true);
    });

    g.addEventListener('dblclick', (ev) => {
      ev.stopPropagation();
      this.onDoubleClickNode?.(node);
    });

    // 绑定代码节点右键事件，先选中节点再触发右键上下文菜单
    g.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.selectNode(node.id, true);
      this.onContextMenuNode?.(node, ev);
    });

    this.nodeLayer.appendChild(g);
  }

  /** 选中节点并高亮其直连上下游边和节点 */
  selectNode(nodeId: string | null, emitCallback = true): void {
    this.selectedNodeId = nodeId;
    const connectedIds = new Set<string>();
    if (nodeId) connectedIds.add(nodeId);

    this.edgeLayer.querySelectorAll('.atlas-edge').forEach((edgeEl) => {
      const from = edgeEl.getAttribute('data-from') || '';
      const to = edgeEl.getAttribute('data-to') || '';
      const active = Boolean(nodeId && (from === nodeId || to === nodeId));
      edgeEl.classList.toggle('is-active', active);
      const pathEl = edgeEl.querySelector('.atlas-edge-path');
      if (pathEl) {
        const isErr = edgeEl.classList.contains('edge-kind-error');
        pathEl.setAttribute(
          'marker-end',
          `url(#${active && !isErr ? 'atlas-arrow-active' : isErr ? 'atlas-arrow-error' : 'atlas-arrow'})`,
        );
      }
      if (active) {
        connectedIds.add(from);
        connectedIds.add(to);
      }
    });

    this.nodeLayer.querySelectorAll('.atlas-node').forEach((nodeEl) => {
      const id = nodeEl.getAttribute('data-id') || '';
      const isSelected = id === nodeId;
      nodeEl.classList.toggle('is-selected', isSelected);
      nodeEl.classList.toggle('is-dimmed', Boolean(nodeId && !connectedIds.has(id)));
      const cardEl = nodeEl.querySelector('.atlas-node-card');
      if (cardEl) {
        cardEl.setAttribute('filter', isSelected ? 'url(#atlas-card-glow)' : 'url(#atlas-card-shadow)');
      }
    });

    if (emitCallback) {
      const node = this.graph?.nodes.find((n) => n.id === nodeId) ?? null;
      this.onSelectNode(node);
    }
  }

  /** 按步进缩放画布 */
  zoomBy(factor: number): void {
    this.userAdjusted = true;
    const rect = this.svg.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const nextScale = Math.max(0.28, Math.min(2.2, this.scale * factor));
    const ratio = nextScale / this.scale;
    this.tx = cx - (cx - this.tx) * ratio;
    this.ty = cy - (cy - this.ty) * ratio;
    this.scale = nextScale;
    this.applyTransform();
  }

  /** 按布局方向自适应居中和定位入口，确保常见路线 100% 完整落进可视区 */
  fitView(): void {
    const rect = this.svg.getBoundingClientRect();
    const viewW = Math.max(280, rect.width || this.host.clientWidth || 720);
    const viewH = Math.max(220, rect.height || this.host.clientHeight || 460);

    // 预留悬浮毛玻璃工具栏的顶部安全空间
    const topSafe = 66;
    const availW = Math.max(220, viewW - 40);
    const availH = Math.max(160, viewH - topSafe - 24);

    const scaleX = availW / Math.max(1, this.worldW);
    const scaleY = availH / Math.max(1, this.worldH);
    const fitScale = Math.min(scaleX, scaleY);
    const minReadable = this.layout === 'vertical' ? 0.68 : 0.62;
    this.scale = Math.max(minReadable, Math.min(1.04, fitScale));

    const contentW = this.worldW * this.scale;
    const contentH = this.worldH * this.scale;

    if (this.layout === 'vertical') {
      this.tx = contentW > availW ? 20 : (viewW - contentW) / 2;
      this.ty = contentH > availH ? topSafe : topSafe + Math.max(0, (availH - contentH) / 2);
    } else {
      this.tx = contentW > availW ? 20 : (viewW - contentW) / 2;
      this.ty =
        contentH > availH
          ? topSafe
          : topSafe + Math.max(0, Math.min((availH - contentH) / 2, availH * 0.32));
    }

    this.applyTransform();
  }

  private applyTransform(): void {
    this.viewport.setAttribute('transform', `translate(${this.tx}, ${this.ty}) scale(${this.scale})`);
  }
}
