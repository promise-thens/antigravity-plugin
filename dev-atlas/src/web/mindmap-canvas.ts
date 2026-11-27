import type {
  BusinessFlow,
  BusinessFlowStep,
  BusinessTriggerKind,
  ProjectBusinessOverview,
} from '../shared/protocol.js';

export type MindMapNodeKind = 'root' | 'domain' | 'flow' | 'step';
export type StepLaneKind = 'fe' | 'api' | 'be' | 'db' | 'async' | 'error';

/** 导图卡片右上角紧凑语义角标 */
export interface MindMapBadge {
  label: string;
  kind: 'formula' | 'data' | 'ui' | 'warn' | 'stale' | 'outline';
}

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
  /** 当前业务功能或模块是否仍包含未深挖源码的骨架节点 */
  isOutline?: boolean;
  /** 模块节点的深挖进度统计 */
  progress?: { detailed: number; total: number };
  /** 当前模块、业务功能或步骤是否命中关联源码文件变更 */
  isStale?: boolean;
  laneKind?: StepLaneKind;
  triggerKind?: BusinessTriggerKind;
  badges?: MindMapBadge[];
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
const ROW_GAP = 16;
const PAD_X = 48;
const PAD_Y = 48;

const TRIGGER_LABELS: Record<BusinessTriggerKind, string> = {
  ui_action: '界面操作',
  api: '接口调用',
  cron: '定时任务',
  event: '事件/消息',
  webhook: '外部回调',
  manual: '手工整理',
};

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

/** 根据步骤泳道文案和异常标记归类前端/接口/后端/取数/异步色标 */
function classifyLaneKind(lane?: string, isErrorPath?: boolean): StepLaneKind {
  if (isErrorPath) return 'error';
  const text = (lane || '').trim();
  if (!text) return 'be';
  if (/异步|定时|任务|事件|消息|回调|cron|mq|job/i.test(text)) return 'async';
  if (/库|表|持久|sql|存储|缓存|redis|db|取数/i.test(text)) return 'db';
  if (/接口|网关|路由|api|http|controller/i.test(text)) return 'api';
  if (/前端|页面|交互|画布|视图|ui|canvas/i.test(text)) return 'fe';
  return 'be';
}

/** 计算导图单个节点的视觉宽高 */
function getNodeSize(node: MindMapNode): { w: number; h: number } {
  switch (node.kind) {
    case 'root':
      return { w: 224, h: node.subtitle ? 66 : 48 };
    case 'domain':
      return { w: 176, h: 48 };
    case 'flow':
      return { w: 228, h: 52 };
    case 'step':
      return { w: 262, h: node.subtitle ? 58 : 46 };
  }
}

/**
 * 将项目业务概览与业务动作清单构建为横向思维导图树：
 * 层级依次为 `root（项目）→ domain（业务模块）→ flow（业务功能）→ step（执行步骤）`，
 * 并附带触发方式、泳道分类及公式/取数/页面联动/待确认紧凑角标。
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
    const isOutline = flow.detailLevel === 'outline' || (!flow.detailLevel && flow.steps.length === 0);
    const unconfirmedCount = flow.steps.filter((s) => s.confidence === 'unconfirmed').length;
    const trigLabel = flow.triggerKind ? TRIGGER_LABELS[flow.triggerKind] : '业务流程';
    const subParts = isOutline ? [trigLabel, '待深挖'] : [trigLabel, `${flow.steps.length} 步`];
    if (!isOutline && unconfirmedCount > 0) subParts.push(`${unconfirmedCount} 待确认`);
    if (flow.stale) subParts.push('源码已变');
    const flowSub = subParts.join(' · ');
    const changedStepSet = new Set(flow.changedStepIds || []);

    const stepNodes: MindMapNode[] = expanded
      ? flow.steps.map((step, idx) => {
          const firstRef = step.codeRefs?.[0];
          const refLabel = firstRef
            ? `${shortFileName(firstRef.filePath)}${firstRef.line ? `:${firstRef.line}` : ''}`
            : '';
          const stepSub = [step.lane?.trim(), refLabel].filter(Boolean).join(' · ') || undefined;
          const isStepStale = changedStepSet.has(step.id);

          const badges: MindMapBadge[] = [];
          if (step.formula?.trim()) badges.push({ label: 'fx', kind: 'formula' });
          if (step.dataSources && step.dataSources.length > 0) {
            badges.push({ label: 'DB', kind: 'data' });
          }
          if (step.uiEffect?.trim()) badges.push({ label: 'UI', kind: 'ui' });
          if (step.confidence === 'unconfirmed') badges.push({ label: '!', kind: 'warn' });
          if (isStepStale) badges.push({ label: '改', kind: 'stale' });

          return {
            id: `step:${flow.id}:${step.id}`,
            kind: 'step',
            title: `${idx + 1}. ${step.title}`,
            ...(stepSub ? { subtitle: stepSub } : {}),
            expanded: false,
            hasChildren: false,
            childCount: 0,
            ...(step.isErrorPath ? { isError: true } : {}),
            ...(isStepStale ? { isStale: true } : {}),
            laneKind: classifyLaneKind(step.lane, step.isErrorPath),
            ...(badges.length > 0 ? { badges } : {}),
            children: [],
            domainPath,
            flow,
            step,
            stepIndex: idx,
          };
        })
      : [];

    const flowBadges: MindMapBadge[] = [];
    if (isOutline) flowBadges.push({ label: '待挖', kind: 'outline' });
    if (flow.stale) flowBadges.push({ label: '改', kind: 'stale' });

    return {
      id: flowNodeId,
      kind: 'flow',
      title: flow.title,
      subtitle: flowSub,
      expanded,
      hasChildren: flow.steps.length > 0,
      childCount: flow.steps.length,
      ...(isOutline ? { isOutline: true } : {}),
      ...(flow.stale ? { isStale: true } : {}),
      ...(flowBadges.length > 0 ? { badges: flowBadges } : {}),
      ...(flow.triggerKind ? { triggerKind: flow.triggerKind } : {}),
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
    const isStale = allChildren.some((child) => Boolean(child.isStale));

    // 汇总当前业务模块及子模块的深挖完成率
    let detailed = 0;
    let total = 0;
    for (const sub of subDomains) {
      if (sub.progress) {
        detailed += sub.progress.detailed;
        total += sub.progress.total;
      }
    }
    for (const f of bucket.flows) {
      total += 1;
      if (!(f.detailLevel === 'outline' || (!f.detailLevel && f.steps.length === 0))) {
        detailed += 1;
      }
    }
    const hasOutline = total > 0 && detailed < total;
    const domainSub =
      total > 0
        ? detailed === total
          ? `${detailed}/${total} 已深挖`
          : `已深挖 ${detailed}/${total}`
        : undefined;

    return {
      id: nodeId,
      kind: 'domain',
      title: bucket.name,
      ...(domainSub ? { subtitle: domainSub } : {}),
      expanded,
      hasChildren: allChildren.length > 0,
      childCount: allChildren.length,
      progress: { detailed, total },
      ...(hasOutline ? { isOutline: true } : {}),
      ...(isStale ? { isStale: true } : {}),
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
 * 横向业务思维导图 SVG 画布：
 * 1. 自左向右无重叠自动排版（root → domain → flow → step），支持逐级展开与收起；
 * 2. 在展开的步骤序列之间绘制竖向顺序箭头连线，直观表达先后流转关系而非并列子节点；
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
  private readonly onContextMenuNode?: (node: MindMapNode, event: MouseEvent) => void;

  constructor(
    host: HTMLElement,
    callbacks: {
      onSelectNode: (node: MindMapNode) => void;
      onToggleExpand: (nodeId: string) => void;
      onContextMenuNode?: (node: MindMapNode, event: MouseEvent) => void;
    },
  ) {
    this.host = host;
    this.onSelectNode = callbacks.onSelectNode;
    this.onToggleExpand = callbacks.onToggleExpand;
    this.onContextMenuNode = callbacks.onContextMenuNode;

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

    // 3.5 在同一业务功能下相邻步骤间绘制竖向顺序箭头，直观体现 1 → 2 → 3 执行顺序
    for (const box of this.boxes.values()) {
      if (box.node.kind !== 'flow' || !box.node.expanded || box.node.children.length < 2) {
        continue;
      }
      for (let i = 0; i < box.node.children.length - 1; i += 1) {
        const curBox = this.boxes.get(box.node.children[i].id);
        const nextBox = this.boxes.get(box.node.children[i + 1].id);
        if (!curBox || !nextBox) continue;
        const lineX = curBox.x + 22;
        const y1 = curBox.y + curBox.h + 1;
        const y2 = nextBox.y - 1;
        if (y2 <= y1 + 4) continue;
        const isErr = Boolean(nextBox.node.isError);

        this.edgeLayer.appendChild(
          svgEl('path', {
            d: `M ${lineX} ${y1} L ${lineX} ${y2 - 3.5}`,
            class: `mm-step-seq-line${isErr ? ' is-error' : ''}`,
          }),
        );
        this.edgeLayer.appendChild(
          svgEl('path', {
            d: `M ${lineX - 3.5} ${y2 - 5} L ${lineX} ${y2} L ${lineX + 3.5} ${y2 - 5}`,
            class: `mm-step-seq-arrow${isErr ? ' is-error' : ''}`,
          }),
        );
      }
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
    const extraCls = [
      node.kind === 'step' && node.laneKind ? `mm-lane-${node.laneKind}` : '',
      node.kind === 'flow' && node.triggerKind ? `mm-trigger-${node.triggerKind}` : '',
      node.isError ? 'is-error' : '',
      node.isOutline ? 'is-outline' : '',
      node.isStale ? 'is-stale' : '',
    ]
      .filter(Boolean)
      .join(' ');

    const g = svgEl('g', {
      class: `mm-node mm-kind-${node.kind}${extraCls ? ` ${extraCls}` : ''}`,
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
          y: 8,
          width: 4,
          height: h - 16,
          rx: 2,
          class: 'mm-flow-stripe',
        }),
      );
    } else if (node.kind === 'step') {
      g.appendChild(
        svgEl('rect', {
          x: 0,
          y: 8,
          width: 4,
          height: h - 16,
          rx: 2,
          class: 'mm-step-stripe',
        }),
      );
    }

    // 模块节点存在关联代码变更时，在右上角点亮小橙点提示
    if (node.kind === 'domain' && node.isStale) {
      g.appendChild(
        svgEl('circle', {
          cx: w - 11,
          cy: 10,
          r: 3.8,
          class: 'mm-domain-stale-dot',
        }),
      );
    }

    // 业务功能与步骤卡片右上角紧凑语义角标（公式 fx / 取数 DB / 页面 UI / 待确认 ! / 源码变更 改 / 待挖）
    let badgesTotalW = 0;
    if ((node.kind === 'step' || node.kind === 'flow') && node.badges && node.badges.length > 0) {
      let cursorRight = w - 10;
      for (let i = node.badges.length - 1; i >= 0; i -= 1) {
        const badge = node.badges[i];
        const hasNonAscii = /[^\x00-\x7f]/.test(badge.label);
        const bw = hasNonAscii
          ? badge.label.length >= 2
            ? 28
            : 18
          : badge.label.length >= 2
            ? 22
            : 16;
        const bh = 16;
        const bx = cursorRight - bw;
        const by = 8;

        const bg = svgEl('g', {
          class: `mm-badge mm-badge-${badge.kind}`,
          transform: `translate(${bx}, ${by})`,
        });
        bg.appendChild(
          svgEl('rect', {
            x: 0,
            y: 0,
            width: bw,
            height: bh,
            rx: 4,
            ry: 4,
            class: 'mm-badge-bg',
          }),
        );
        const bt = svgEl('text', {
          x: bw / 2,
          y: 11.5,
          'text-anchor': 'middle',
          class: 'mm-badge-text',
        });
        bt.textContent = badge.label;
        bg.appendChild(bt);
        g.appendChild(bg);

        cursorRight = bx - 4;
        badgesTotalW += bw + 4;
      }
    }

    const titleText = svgEl('text', {
      x: node.kind === 'domain' ? w / 2 : 14,
      y:
        node.kind === 'domain'
          ? node.subtitle
            ? 19
            : 26
          : node.subtitle
            ? Math.round(h * 0.42)
            : Math.round(h / 2 + 4.5),
      class: 'mm-node-title',
      ...(node.kind === 'domain' ? { 'text-anchor': 'middle' } : {}),
    });

    const maxUnits =
      node.kind === 'domain'
        ? 12
        : node.kind === 'root'
          ? 14
          : node.kind === 'flow'
            ? Math.max(10.5, 15 - badgesTotalW / 11)
            : Math.max(9.5, 17.5 - badgesTotalW / 11);
    titleText.textContent = clampDisplayText(node.title, maxUnits);
    g.appendChild(titleText);

    if (node.subtitle) {
      const subText = svgEl('text', {
        x: node.kind === 'domain' ? w / 2 : 14,
        y: node.kind === 'domain' ? 33 : Math.round(h * 0.74),
        class: 'mm-node-sub',
        ...(node.kind === 'domain' ? { 'text-anchor': 'middle' } : {}),
      });
      const subMaxUnits =
        node.kind === 'root' ? 17 : node.kind === 'domain' ? 16 : node.kind === 'flow' ? 23 : 26;
      subText.textContent = clampDisplayText(node.subtitle, subMaxUnits);
      g.appendChild(subText);
    }

    // 在模块胶囊底部绘制紧凑深挖覆盖率进度条
    if (node.kind === 'domain' && node.progress && node.progress.total > 0) {
      const trackX = 16;
      const trackW = w - 32;
      const trackY = h - 7;
      g.appendChild(
        svgEl('rect', {
          x: trackX,
          y: trackY,
          width: trackW,
          height: 3,
          rx: 1.5,
          ry: 1.5,
          class: 'mm-domain-prog-track',
        }),
      );
      const ratio = Math.max(0, Math.min(1, node.progress.detailed / node.progress.total));
      const fillW = Math.round(trackW * ratio);
      if (fillW > 0) {
        g.appendChild(
          svgEl('rect', {
            x: trackX,
            y: trackY,
            width: fillW,
            height: 3,
            rx: 1.5,
            ry: 1.5,
            class: `mm-domain-prog-fill${ratio >= 1 ? ' is-complete' : ''}`,
          }),
        );
      }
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

    // 绑定节点右键菜单事件，先高亮选中当前节点再交由外层弹出 AI 研究菜单
    g.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.selectNode(node.id, true);
      this.onContextMenuNode?.(node, ev);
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
