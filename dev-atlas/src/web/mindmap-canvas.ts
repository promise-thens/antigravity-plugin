import type {
  BusinessFlow,
  BusinessFlowStep,
  ProjectBusinessOverview,
} from '../shared/protocol.js';

export type MindMapNodeKind = 'root' | 'domain' | 'flow' | 'step';

/** 业务思维导图节点数据模型 */
export interface MindMapNode {
  id: string;
  kind: MindMapNodeKind;
  title: string;
  subtitle?: string;
  expanded: boolean;
  hasChildren: boolean;
  childCount: number;
  isError?: boolean;
  children: MindMapNode[];
  domainPath?: string[];
  flow?: BusinessFlow;
  step?: BusinessFlowStep;
  stepIndex?: number;
}

interface LayoutBox {
  node: MindMapNode;
  x: number;
  y: number;
  w: number;
  h: number;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const COL_GAP = 64;
const ROW_GAP = 14;
const PAD_X = 48;
const PAD_Y = 48;

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

/** 按视觉宽度截断文本（中文计 1，ASCII 计 0.56），防止中英文混排过早截断或溢出卡片 */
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

/** 提取文件路径末级文件名用于步骤副标题 */
function shortFileName(filePath?: string): string {
  if (!filePath) return '';
  const clean = filePath.replace(/\\/g, '/');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

/** 计算导图单个节点的视觉宽高 */
function getNodeSize(node: MindMapNode): { w: number; h: number } {
  switch (node.kind) {
    case 'root':
      return { w: 224, h: node.subtitle ? 66 : 48 };
    case 'domain':
      return { w: 158, h: 40 };
    case 'flow':
      return { w: 214, h: 44 };
    case 'step':
      return { w: 228, h: node.subtitle ? 54 : 42 };
  }
}

/**
 * 将项目业务概览与业务动作清单构建为横向思维导图树：
 * 层级依次为 `root（项目）→ domain（业务模块）→ flow（业务功能）→ step（执行步骤）`。
 */
export function buildBusinessMindMapTree(
  repoName: string,
  overview: ProjectBusinessOverview | null,
  flows: BusinessFlow[],
  expandedIds: Set<string>,
): MindMapNode {
  interface TempDomainBucket {
    name: string;
    fullPath: string;
    domainPath: string[];
    children: Map<string, TempDomainBucket>;
    flows: BusinessFlow[];
  }

  const domainRoot: TempDomainBucket = {
    name: '',
    fullPath: '',
    domainPath: [],
    children: new Map(),
    flows: [],
  };

  for (const flow of flows) {
    const segs =
      Array.isArray(flow.domainPath) && flow.domainPath.length > 0
        ? flow.domainPath
        : ['未分组业务'];
    let cursor = domainRoot;
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i];
      const nextPath = cursor.fullPath ? `${cursor.fullPath}/${seg}` : seg;
      let child = cursor.children.get(seg);
      if (!child) {
        child = {
          name: seg,
          fullPath: nextPath,
          domainPath: segs.slice(0, i + 1),
          children: new Map(),
          flows: [],
        };
        cursor.children.set(seg, child);
      }
      cursor = child;
    }
    cursor.flows.push(flow);
  }

  const buildFlowNode = (flow: BusinessFlow, domainPath: string[]): MindMapNode => {
    const flowNodeId = `flow:${flow.id}`;
    const expanded = expandedIds.has(flowNodeId);
    const stepNodes: MindMapNode[] = expanded
      ? flow.steps.map((step, idx) => {
          const firstRef = step.codeRefs?.[0];
          const refLabel = firstRef
            ? `${shortFileName(firstRef.filePath)}${firstRef.line ? `:${firstRef.line}` : ''}`
            : undefined;
          return {
            id: `step:${flow.id}:${step.id}`,
            kind: 'step',
            title: `${idx + 1}. ${step.title}`,
            ...(refLabel ? { subtitle: refLabel } : {}),
            expanded: false,
            hasChildren: false,
            childCount: 0,
            ...(step.isErrorPath ? { isError: true } : {}),
            children: [],
            domainPath,
            flow,
            step,
            stepIndex: idx,
          };
        })
      : [];

    return {
      id: flowNodeId,
      kind: 'flow',
      title: flow.title,
      expanded,
      hasChildren: flow.steps.length > 0,
      childCount: flow.steps.length,
      children: stepNodes,
      domainPath,
      flow,
    };
  };

  const buildDomainNode = (bucket: TempDomainBucket): MindMapNode => {
    const nodeId = `domain:${bucket.fullPath}`;
    const expanded = expandedIds.has(nodeId);

    const subDomains = Array.from(bucket.children.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((child) => buildDomainNode(child));
    const flowNodes = bucket.flows.map((f) => buildFlowNode(f, bucket.domainPath));
    const allChildren = [...subDomains, ...flowNodes];

    return {
      id: nodeId,
      kind: 'domain',
      title: bucket.name,
      expanded,
      hasChildren: allChildren.length > 0,
      childCount: allChildren.length,
      children: expanded ? allChildren : [],
      domainPath: bucket.domainPath,
    };
  };

  const topDomains = Array.from(domainRoot.children.values())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((bucket) => buildDomainNode(bucket));

  return {
    id: 'root',
    kind: 'root',
    title: repoName || '当前项目',
    subtitle: overview?.summary || '点击右侧查看或编辑项目定位',
    expanded: true,
    hasChildren: topDomains.length > 0,
    childCount: topDomains.length,
    children: topDomains,
  };
}

/**
 * 极简横向业务思维导图 SVG 画布：
 * 1. 自左向右无重叠自动排版（root → domain → flow → step），支持逐级展开与收起；
 * 2. 平滑三次贝塞尔曲线连接，点击节点即可同步右侧纯阅读卡与左侧业务大纲；
 * 3. 原生支持拖动画布平移、滚轮居中缩放以及按节点 ID 平滑定位。
 */
export class BusinessMindMap {
  private readonly host: HTMLElement;
  private readonly svg: SVGSVGElement;
  private readonly viewport: SVGGElement;
  private readonly edgeLayer: SVGGElement;
  private readonly nodeLayer: SVGGElement;

  private rootNode: MindMapNode | null = null;
  private boxes = new Map<string, LayoutBox>();
  private parentMap = new Map<string, string>();
  private selectedNodeId: string | null = null;

  private scale = 1;
  private tx = 32;
  private ty = 32;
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

  private readonly onSelectNode: (node: MindMapNode) => void;
  private readonly onToggleExpand: (nodeId: string) => void;

  constructor(
    host: HTMLElement,
    callbacks: {
      onSelectNode: (node: MindMapNode) => void;
      onToggleExpand: (nodeId: string) => void;
    },
  ) {
    this.host = host;
    this.onSelectNode = callbacks.onSelectNode;
    this.onToggleExpand = callbacks.onToggleExpand;

    this.svg = svgEl('svg', { class: 'atlas-svg mm-svg' });

    const defs = svgEl('defs');
    const shadow = svgEl('filter', {
      id: 'mm-card-shadow',
      x: '-12%',
      y: '-12%',
      width: '124%',
      height: '132%',
    });
    shadow.appendChild(
      svgEl('feDropShadow', {
        dx: 0,
        dy: 2,
        stdDeviation: 3.5,
        'flood-color': '#0f172a',
        'flood-opacity': '0.08',
      }),
    );
    defs.appendChild(shadow);

    const glow = svgEl('filter', {
      id: 'mm-card-glow',
      x: '-16%',
      y: '-16%',
      width: '132%',
      height: '140%',
    });
    glow.appendChild(
      svgEl('feDropShadow', {
        dx: 0,
        dy: 4,
        stdDeviation: 6,
        'flood-color': '#2563eb',
        'flood-opacity': '0.22',
      }),
    );
    defs.appendChild(glow);

    this.svg.appendChild(defs);

    this.viewport = svgEl('g', { class: 'mm-viewport' });
    this.edgeLayer = svgEl('g', { class: 'mm-edges' });
    this.nodeLayer = svgEl('g', { class: 'mm-nodes' });
    this.viewport.append(this.edgeLayer, this.nodeLayer);
    this.svg.appendChild(this.viewport);
    this.host.appendChild(this.svg);

    this.bindInteractions();

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (this.rootNode && !this.userAdjusted) {
          this.fitView();
        }
      });
      this.resizeObserver.observe(this.host);
    }
  }

  private bindInteractions(): void {
    this.svg.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      const target = ev.target as Element | null;
      if (target?.closest('.mm-node') || target?.closest('.mm-toggle-btn')) return;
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
        const nextScale = Math.max(0.32, Math.min(2.0, this.scale * factor));
        const ratio = nextScale / this.scale;
        this.tx = pointerX - (pointerX - this.tx) * ratio;
        this.ty = pointerY - (pointerY - this.ty) * ratio;
        this.scale = nextScale;
        this.applyTransform();
      },
      { passive: false },
    );
  }

  /** 渲染横向思维导图并保持或更新选中节点高亮 */
  render(
    root: MindMapNode | null,
    selectedId: string | null = 'root',
    preserveViewport = false,
  ): void {
    this.rootNode = root;
    this.edgeLayer.textContent = '';
    this.nodeLayer.textContent = '';
    this.boxes.clear();
    this.parentMap.clear();

    if (!root) {
      this.selectedNodeId = null;
      return;
    }

    // 1. 自底向上计算每棵子树所需总高度，避免任何节点重叠
    const subtreeHeights = new Map<string, number>();
    const measure = (node: MindMapNode): number => {
      const { h } = getNodeSize(node);
      if (!node.expanded || node.children.length === 0) {
        subtreeHeights.set(node.id, h);
        return h;
      }
      let childrenTotal = 0;
      node.children.forEach((child, idx) => {
        if (idx > 0) childrenTotal += ROW_GAP;
        childrenTotal += measure(child);
      });
      const total = Math.max(h, childrenTotal);
      subtreeHeights.set(node.id, total);
      return total;
    };

    const rootHeight = measure(root);
    let maxRight = 0;

    // 2. 自左向右递归摆放节点，父节点垂直居中于其可见子节点区间
    const place = (node: MindMapNode, x: number, topY: number, subH: number) => {
      const { w, h } = getNodeSize(node);
      const y = topY + (subH - h) / 2;
      this.boxes.set(node.id, { node, x, y, w, h });
      maxRight = Math.max(maxRight, x + w + 28);

      if (!node.expanded || node.children.length === 0) return;
      let childrenTotal = 0;
      node.children.forEach((child, idx) => {
        if (idx > 0) childrenTotal += ROW_GAP;
        childrenTotal += subtreeHeights.get(child.id) || getNodeSize(child).h;
      });
      let cursorY = topY + (subH - childrenTotal) / 2;
      for (const child of node.children) {
        this.parentMap.set(child.id, node.id);
        const cSubH = subtreeHeights.get(child.id) || getNodeSize(child).h;
        place(child, x + w + COL_GAP, cursorY, cSubH);
        cursorY += cSubH + ROW_GAP;
      }
    };

    place(root, PAD_X, PAD_Y, rootHeight);
    this.worldW = Math.max(360, maxRight + PAD_X);
    this.worldH = Math.max(240, rootHeight + PAD_Y * 2);

    // 3. 绘制平滑贝塞尔分支连线
    for (const box of this.boxes.values()) {
      const parentId = this.parentMap.get(box.node.id);
      if (!parentId) continue;
      const pBox = this.boxes.get(parentId);
      if (!pBox) continue;

      const x1 = pBox.x + pBox.w;
      const y1 = pBox.y + pBox.h / 2;
      const x2 = box.x;
      const y2 = box.y + box.h / 2;
      const mx = x1 + (x2 - x1) * 0.5;
      const d = `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;

      this.edgeLayer.appendChild(
        svgEl('path', {
          d,
          class: `mm-branch-path${box.node.isError ? ' is-error' : ''}`,
          'data-from': parentId,
          'data-to': box.node.id,
        }),
      );
    }

    // 4. 绘制思维导图卡片节点
    for (const box of this.boxes.values()) {
      this.drawNode(box);
    }

    const nextSelected =
      selectedId && this.boxes.has(selectedId) ? selectedId : root.id;
    this.selectNode(nextSelected, false);

    if (!preserveViewport) {
      this.userAdjusted = false;
      this.fitView();
      requestAnimationFrame(() => {
        if (!this.userAdjusted) this.fitView();
      });
    }
  }

  private drawNode(box: LayoutBox): void {
    const { node, x, y, w, h } = box;
    const g = svgEl('g', {
      class: `mm-node mm-kind-${node.kind}${node.isError ? ' is-error' : ''}`,
      transform: `translate(${x}, ${y})`,
      'data-id': node.id,
    });

    const rx = node.kind === 'domain' ? 20 : 11;
    g.appendChild(
      svgEl('rect', {
        x: 0,
        y: 0,
        width: w,
        height: h,
        rx,
        ry: rx,
        class: 'mm-card',
        filter: 'url(#mm-card-shadow)',
      }),
    );

    if (node.kind === 'flow') {
      g.appendChild(
        svgEl('rect', {
          x: 0,
          y: 7,
          width: 3.5,
          height: h - 14,
          rx: 2,
          class: 'mm-flow-stripe',
        }),
      );
    }

    const titleText = svgEl('text', {
      x: node.kind === 'domain' ? w / 2 : 14,
      y: node.subtitle ? Math.round(h * 0.42) : Math.round(h / 2 + 4.5),
      class: 'mm-node-title',
      ...(node.kind === 'domain' ? { 'text-anchor': 'middle' } : {}),
    });

    const maxUnits =
      node.kind === 'domain'
        ? 10.5
        : node.kind === 'root'
          ? 14
          : node.kind === 'flow'
            ? 14
            : 15.5;
    titleText.textContent = clampDisplayText(node.title, maxUnits);
    g.appendChild(titleText);

    if (node.subtitle) {
      const subText = svgEl('text', {
        x: 14,
        y: Math.round(h * 0.74),
        class: 'mm-node-sub',
      });
      subText.textContent = clampDisplayText(node.subtitle, node.kind === 'root' ? 17 : 22);
      g.appendChild(subText);
    }

    // 只要存在子节点就在卡片右侧挂一个极简 +/- 展开小圆钮
    if (node.hasChildren) {
      const btnText = node.expanded ? '−' : `+${node.childCount}`;
      const btnW = node.expanded ? 20 : node.childCount >= 10 ? 28 : 22;
      const btnH = 20;
      const btnG = svgEl('g', {
        class: `mm-toggle-btn${node.expanded ? ' is-expanded' : ''}`,
        transform: `translate(${w - 6}, ${h / 2 - btnH / 2})`,
      });
      btnG.appendChild(
        svgEl('rect', {
          x: 0,
          y: 0,
          width: btnW,
          height: btnH,
          rx: 10,
          ry: 10,
          class: 'mm-toggle-bg',
        }),
      );
      const t = svgEl('text', {
        x: btnW / 2,
        y: 13.5,
        'text-anchor': 'middle',
        class: 'mm-toggle-text',
      });
      t.textContent = btnText;
      btnG.appendChild(t);
      btnG.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.onToggleExpand(node.id);
      });
      g.appendChild(btnG);
    }

    g.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.selectNode(node.id, true);
    });

    g.addEventListener('dblclick', (ev) => {
      ev.stopPropagation();
      if (node.hasChildren) {
        this.onToggleExpand(node.id);
      }
    });

    this.nodeLayer.appendChild(g);
  }

  /** 选中思维导图节点，并高亮从根到当前节点及直连子分支的连线 */
  selectNode(nodeId: string | null, emitCallback = true): void {
    this.selectedNodeId = nodeId;
    const activeEdges = new Set<string>();
    if (nodeId) {
      let cur: string | undefined = nodeId;
      while (cur) {
        const parent = this.parentMap.get(cur);
        if (parent) {
          activeEdges.add(`${parent}->${cur}`);
        }
        cur = parent;
      }
    }

    this.edgeLayer.querySelectorAll('.mm-branch-path').forEach((edgeEl) => {
      const from = edgeEl.getAttribute('data-from') || '';
      const to = edgeEl.getAttribute('data-to') || '';
      const isActive =
        activeEdges.has(`${from}->${to}`) || Boolean(nodeId && from === nodeId);
      edgeEl.classList.toggle('is-active', isActive);
    });

    this.nodeLayer.querySelectorAll('.mm-node').forEach((nodeEl) => {
      const id = nodeEl.getAttribute('data-id') || '';
      const isSelected = id === nodeId;
      nodeEl.classList.toggle('is-selected', isSelected);
      const card = nodeEl.querySelector('.mm-card');
      if (card) {
        card.setAttribute('filter', isSelected ? 'url(#mm-card-glow)' : 'url(#mm-card-shadow)');
      }
    });

    if (emitCallback && nodeId) {
      const box = this.boxes.get(nodeId);
      if (box) this.onSelectNode(box.node);
    }
  }

  /** 将指定节点平滑移动到可视区舒适位置 */
  focusNode(nodeId: string): void {
    const box = this.boxes.get(nodeId);
    if (!box) return;
    const rect = this.svg.getBoundingClientRect();
    const viewW = Math.max(300, rect.width || this.host.clientWidth || 720);
    const viewH = Math.max(220, rect.height || this.host.clientHeight || 460);

    this.userAdjusted = true;
    this.scale = Math.max(0.78, Math.min(1.12, this.scale));
    const cx = box.x + box.w / 2;
    const cy = box.y + box.h / 2;
    this.tx = viewW * 0.42 - cx * this.scale;
    this.ty = viewH * 0.5 - cy * this.scale;
    this.applyTransform();
  }

  /** 自适应居中展示当前思维导图 */
  fitView(): void {
    if (!this.rootNode || this.boxes.size === 0) return;
    const rect = this.svg.getBoundingClientRect();
    const viewW = Math.max(300, rect.width || this.host.clientWidth || 720);
    const viewH = Math.max(220, rect.height || this.host.clientHeight || 460);

    const availW = Math.max(240, viewW - 36);
    const availH = Math.max(180, viewH - 36);
    const fitScale = Math.min(availW / this.worldW, availH / this.worldH);
    this.scale = Math.max(0.55, Math.min(1.06, fitScale));

    const contentW = this.worldW * this.scale;
    const contentH = this.worldH * this.scale;
    this.tx = contentW > availW ? 18 : (viewW - contentW) / 2;
    this.ty = contentH > availH ? 18 : (viewH - contentH) / 2;
    this.applyTransform();
  }

  private applyTransform(): void {
    this.viewport.setAttribute('transform', `translate(${this.tx}, ${this.ty}) scale(${this.scale})`);
  }
}
