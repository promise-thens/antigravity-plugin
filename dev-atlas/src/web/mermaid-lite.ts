/** 支持的轻量 Mermaid 节点形状 */
export type MermaidNodeShape = 'rect' | 'round' | 'diamond' | 'stadium' | 'circle' | 'subroutine';

/** 支持的轻量 Mermaid 连线样式 */
export type MermaidEdgeStyle = 'normal' | 'dotted' | 'thick';

/** 支持的轻量 Mermaid 流程图方向 */
export type MermaidDirection = 'TD' | 'TB' | 'LR' | 'RL' | 'BT';

/** 轻量 Mermaid 渲染返回结果 */
export type MermaidLiteResult =
  | {
      supported: true;
      diagramType: string;
      svg: SVGSVGElement;
      nodeCount: number;
      edgeCount: number;
    }
  | {
      supported: false;
      diagramType: string;
      reason?: string;
    };

interface ParsedNode {
  id: string;
  label: string;
  shape: MermaidNodeShape;
  explicit: boolean;
  subgraphId?: string;
  order: number;
}

interface ParsedEdge {
  from: string;
  to: string;
  label: string;
  style: MermaidEdgeStyle;
  arrow: boolean;
  bidirectional: boolean;
}

interface ParsedSubgraph {
  id: string;
  title: string;
  order: number;
}

interface LayoutNode extends ParsedNode {
  layer: number;
  track: number;
  lines: string[];
  w: number;
  h: number;
  x: number;
  y: number;
}

interface SubgraphBox {
  id: string;
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_NODES = 120;
const MAX_EDGES = 300;
let nextDiagramUid = 1;

/** 创建带属性的 SVG DOM 元素（严格遵循零 innerHTML 安全约束） */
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

/** 去除外层双引号并反转义常见转义字符 */
function unquoteLabel(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\n/g, '\n');
  }
  return trimmed.replace(/\\n/g, '\n');
}

/** 估算字符串的视觉宽度单位（中文/全角记 2，ASCII 记 1） */
function visualWidthUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    units += code > 0xff ? 2 : 1;
  }
  return units;
}

/** 将节点标签按 <br> / 换行符切分并按宽度温和换行，避免节点卡片过宽 */
function wrapLabelLines(rawLabel: string, maxUnits = 26, maxLines = 4): string[] {
  const normalized = rawLabel
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!normalized) return [''];

  const out: string[] = [];
  for (const para of normalized.split('\n')) {
    const clean = para.trim();
    if (!clean) continue;
    let current = '';
    let units = 0;
    for (const ch of clean) {
      const chUnits = (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
      if (units + chUnits > maxUnits && current) {
        out.push(current);
        current = ch;
        units = chUnits;
      } else {
        current += ch;
        units += chUnits;
      }
    }
    if (current) out.push(current);
  }

  if (out.length === 0) return [normalized];
  if (out.length > maxLines) {
    const sliced = out.slice(0, maxLines);
    const last = sliced[maxLines - 1];
    sliced[maxLines - 1] = last.length > 1 ? `${last.slice(0, -1)}…` : `${last}…`;
    return sliced;
  }
  return out;
}

/** 剥离首部 YAML frontmatter 与 %%{init:...}%% 指令，返回干净语句数组 */
function extractStatements(source: string): string[] {
  let cleaned = source.replace(/\r\n/g, '\n').trim();
  // 剥离可选 YAML frontmatter（---\n...\n---）
  if (cleaned.startsWith('---')) {
    const fmMatch = /^---\n[\s\S]*?\n---(?:\n|$)/.exec(cleaned);
    if (fmMatch) {
      cleaned = cleaned.slice(fmMatch[0].length);
    }
  }
  // 剥离 Mermaid init 块注释 %%{ ... }%%
  cleaned = cleaned.replace(/%%\{[\s\S]*?\}%%/g, '');

  const statements: string[] = [];
  for (const rawLine of cleaned.split('\n')) {
    // 跳过引号外的 %% 行内/整行注释，并按引号外的分号切分多语句
    let inQuotes = false;
    let escaped = false;
    let buf = '';
    for (let i = 0; i < rawLine.length; i += 1) {
      const ch = rawLine[i];
      if (escaped) {
        buf += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\' && inQuotes) {
        buf += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inQuotes = !inQuotes;
        buf += ch;
        continue;
      }
      if (!inQuotes && ch === '%' && rawLine[i + 1] === '%') {
        break;
      }
      if (!inQuotes && ch === ';') {
        const stmt = buf.trim();
        if (stmt) statements.push(stmt);
        buf = '';
        continue;
      }
      buf += ch;
    }
    const tail = buf.trim();
    if (tail) statements.push(tail);
  }
  return statements;
}

/** 解析 subgraph 头部（支持 subgraph id["标题"] / subgraph id [标题] / subgraph "标题" / subgraph 标题） */
function parseSubgraphHeader(rest: string, autoIndex: number): { id: string; title: string } | null {
  const trimmed = rest.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    const title = unquoteLabel(trimmed);
    return { id: `__sg_${autoIndex}`, title: title || `分组 ${autoIndex}` };
  }

  const bracketMatch = /^([A-Za-z0-9_.\-]+)\s*\[([\s\S]+)\]$/.exec(trimmed);
  if (bracketMatch) {
    const id = bracketMatch[1];
    const title = unquoteLabel(bracketMatch[2]);
    return { id, title: title || id };
  }

  const spaceMatch = /^([A-Za-z0-9_.\-]+)\s+(.+)$/.exec(trimmed);
  if (spaceMatch) {
    // 若写法为 `subgraph 订单 处理` 且首段非纯 ASCII ID，也保留完整标题
    const id = spaceMatch[1];
    const title = unquoteLabel(spaceMatch[2]);
    return { id, title: title || id };
  }

  return { id: trimmed, title: unquoteLabel(trimmed) };
}

/** 在语句指定位置读取单个节点定义（含可选形状与 :::class 后缀） */
function readNodeToken(
  stmt: string,
  startPos: number,
): { id: string; label?: string; shape?: MermaidNodeShape; nextPos: number } | null {
  let pos = startPos;
  const len = stmt.length;
  while (pos < len && /\s/.test(stmt[pos])) pos += 1;
  if (pos >= len) return null;

  // 读取节点标识符，允许单个连字符（如 order-svc），但遇 `--`、`-.`、`->` 立刻停止
  const idStart = pos;
  while (pos < len) {
    const ch = stmt[pos];
    const next = stmt[pos + 1] ?? '';
    if (/[A-Za-z0-9_.]/.test(ch)) {
      pos += 1;
    } else if (ch === '-' && next !== '-' && next !== '.' && next !== '>' && !/\s/.test(next) && next !== '') {
      pos += 1;
    } else {
      break;
    }
  }
  const id = stmt.slice(idStart, pos);
  if (!id) return null;

  let shape: MermaidNodeShape | undefined;
  let label: string | undefined;

  // 匹配节点形状定界符（按双字符优先匹配，并妥善忽略双引号内的嵌套括号）
  const openers: Array<{ open: string; close: string; shape: MermaidNodeShape }> = [
    { open: '([', close: '])', shape: 'stadium' },
    { open: '[(', close: ')]', shape: 'stadium' },
    { open: '((', close: '))', shape: 'circle' },
    { open: '[[', close: ']]', shape: 'subroutine' },
    { open: '[', close: ']', shape: 'rect' },
    { open: '(', close: ')', shape: 'round' },
    { open: '{', close: '}', shape: 'diamond' },
  ];

  for (const spec of openers) {
    if (!stmt.startsWith(spec.open, pos)) continue;
    const contentStart = pos + spec.open.length;
    let scan = contentStart;
    let inQuotes = false;
    let escaped = false;
    let foundClose = -1;

    while (scan < len) {
      const ch = stmt[scan];
      if (escaped) {
        escaped = false;
        scan += 1;
        continue;
      }
      if (ch === '\\' && inQuotes) {
        escaped = true;
        scan += 1;
        continue;
      }
      if (ch === '"') {
        inQuotes = !inQuotes;
        scan += 1;
        continue;
      }
      if (!inQuotes && stmt.startsWith(spec.close, scan)) {
        foundClose = scan;
        break;
      }
      scan += 1;
    }

    if (foundClose < 0) return null;
    shape = spec.shape;
    label = unquoteLabel(stmt.slice(contentStart, foundClose));
    pos = foundClose + spec.close.length;
    break;
  }

  // 跳过节点后缀样式类名（如 :::highlight）
  if (stmt.startsWith(':::', pos)) {
    const clsMatch = /^:::[A-Za-z0-9_-]+/.exec(stmt.slice(pos));
    if (clsMatch) {
      pos += clsMatch[0].length;
    }
  }

  return { id, label, shape, nextPos: pos };
}

/** 读取由 & 连接的一组同级节点 */
function readNodeGroup(
  stmt: string,
  startPos: number,
): { nodes: Array<{ id: string; label?: string; shape?: MermaidNodeShape }>; nextPos: number } | null {
  const first = readNodeToken(stmt, startPos);
  if (!first) return null;
  const items: Array<{ id: string; label?: string; shape?: MermaidNodeShape }> = [
    { id: first.id, label: first.label, shape: first.shape },
  ];
  let pos = first.nextPos;

  while (pos < stmt.length) {
    let probe = pos;
    while (probe < stmt.length && /\s/.test(stmt[probe])) probe += 1;
    if (stmt[probe] !== '&') break;
    const nextNode = readNodeToken(stmt, probe + 1);
    if (!nextNode) return null;
    items.push({ id: nextNode.id, label: nextNode.label, shape: nextNode.shape });
    pos = nextNode.nextPos;
  }

  return { nodes: items, nextPos: pos };
}

/** 读取连线操作符及可选边标签（支持 |label| 与 -- label --> 等多种常见写法） */
function readEdgeOperator(
  stmt: string,
  startPos: number,
): {
  style: MermaidEdgeStyle;
  arrow: boolean;
  bidirectional: boolean;
  label: string;
  nextPos: number;
} | null {
  let pos = startPos;
  while (pos < stmt.length && /\s/.test(stmt[pos])) pos += 1;
  if (pos >= stmt.length) return null;

  const rest = stmt.slice(pos);
  let style: MermaidEdgeStyle = 'normal';
  let arrow = true;
  let bidirectional = false;
  let label = '';
  let consumed = 0;

  const patterns: Array<{
    re: RegExp;
    style: MermaidEdgeStyle;
    arrow: boolean;
    bidirectional: boolean;
    hasInlineLabel?: boolean;
  }> = [
    // 行内文字连线（如 -- 成功 --> / -. 超时 .-> / == 强流转 ==>）
    { re: /^-\.\s+([^\n]+?)\s+\.->/, style: 'dotted', arrow: true, bidirectional: false, hasInlineLabel: true },
    { re: /^-\.\s+([^\n]+?)\s+\.-/, style: 'dotted', arrow: false, bidirectional: false, hasInlineLabel: true },
    { re: /^--\s+([^\n]+?)\s+--+>/, style: 'normal', arrow: true, bidirectional: false, hasInlineLabel: true },
    { re: /^--\s+([^\n]+?)\s+---+/, style: 'normal', arrow: false, bidirectional: false, hasInlineLabel: true },
    { re: /^==\s+([^\n]+?)\s+==+>/, style: 'thick', arrow: true, bidirectional: false, hasInlineLabel: true },
    { re: /^==\s+([^\n]+?)\s+===+/, style: 'thick', arrow: false, bidirectional: false, hasInlineLabel: true },
    // 双向连线
    { re: /^<-+\.+->/, style: 'dotted', arrow: true, bidirectional: true },
    { re: /^<-{2,}>/, style: 'normal', arrow: true, bidirectional: true },
    { re: /^<=+>/, style: 'thick', arrow: true, bidirectional: true },
    // 标准箭头与无箭头连线
    { re: /^-\.+->/, style: 'dotted', arrow: true, bidirectional: false },
    { re: /^-\.+-/, style: 'dotted', arrow: false, bidirectional: false },
    { re: /^-{2,}>/, style: 'normal', arrow: true, bidirectional: false },
    { re: /^-{3,}/, style: 'normal', arrow: false, bidirectional: false },
    { re: /^={2,}>/, style: 'thick', arrow: true, bidirectional: false },
    { re: /^={3,}/, style: 'thick', arrow: false, bidirectional: false },
  ];

  for (const pat of patterns) {
    const m = pat.re.exec(rest);
    if (!m) continue;
    style = pat.style;
    arrow = pat.arrow;
    bidirectional = pat.bidirectional;
    if (pat.hasInlineLabel && m[1]) {
      label = unquoteLabel(m[1]);
    }
    consumed = m[0].length;
    break;
  }

  if (consumed === 0) return null;
  pos += consumed;

  // 处理可选的竖线管道标签：|文本| 或 |"文本"|
  while (pos < stmt.length && /\s/.test(stmt[pos])) pos += 1;
  if (stmt[pos] === '|') {
    let scan = pos + 1;
    let inQuotes = false;
    let escaped = false;
    let endPipe = -1;
    while (scan < stmt.length) {
      const ch = stmt[scan];
      if (escaped) {
        escaped = false;
        scan += 1;
        continue;
      }
      if (ch === '\\' && inQuotes) {
        escaped = true;
        scan += 1;
        continue;
      }
      if (ch === '"') {
        inQuotes = !inQuotes;
        scan += 1;
        continue;
      }
      if (!inQuotes && ch === '|') {
        endPipe = scan;
        break;
      }
      scan += 1;
    }
    if (endPipe < 0) return null;
    label = unquoteLabel(stmt.slice(pos + 1, endPipe));
    pos = endPipe + 1;
  }

  return { style, arrow, bidirectional, label, nextPos: pos };
}

/** 识别首个非空语句并返回流程图方向与类型，非 flowchart/graph 直接返回不支持 */
function detectFlowchartHeader(
  stmt: string,
): { supported: true; diagramType: string; direction: MermaidDirection } | { supported: false; diagramType: string } {
  const m = /^(flowchart|graph)(?:\s+([A-Za-z0-9_-]+))?$/i.exec(stmt.trim());
  if (!m) {
    const firstWord = stmt.trim().split(/[\s:({]+/)[0] || 'mermaid';
    return { supported: false, diagramType: firstWord };
  }
  const diagramType = m[1].toLowerCase();
  const dirRaw = (m[2] || 'TD').toUpperCase();
  if (dirRaw === 'TD' || dirRaw === 'TB' || dirRaw === 'LR' || dirRaw === 'RL' || dirRaw === 'BT') {
    return { supported: true, diagramType, direction: dirRaw };
  }
  return { supported: false, diagramType };
}

/** 对有向图执行带环路保护的分层布局与矢量 SVG 绘制 */
function buildFlowchartSvg(
  direction: MermaidDirection,
  parsedNodes: ParsedNode[],
  parsedEdges: ParsedEdge[],
  parsedSubgraphs: ParsedSubgraph[],
): SVGSVGElement {
  const uid = nextDiagramUid++;
  const isHorizontal = direction === 'LR' || direction === 'RL';
  const nodeMap = new Map<string, LayoutNode>();

  for (const pn of parsedNodes) {
    const lines = wrapLabelLines(pn.label);
    const maxUnits = lines.reduce((m, line) => Math.max(m, visualWidthUnits(line)), 2);
    const textW = Math.round(maxUnits * 7.2 + 8);
    const textH = lines.length * 17;

    let w = Math.max(92, Math.min(256, textW + 28));
    let h = Math.max(38, textH + 20);
    if (pn.shape === 'stadium') {
      w = Math.max(100, Math.min(268, textW + 38));
    } else if (pn.shape === 'subroutine') {
      w = Math.max(104, Math.min(272, textW + 42));
    } else if (pn.shape === 'diamond') {
      w = Math.max(98, Math.min(268, Math.round(textW * 1.42 + 40)));
      h = Math.max(62, Math.min(180, Math.round(textH * 1.42 + 30)));
    } else if (pn.shape === 'circle') {
      const d = Math.max(58, Math.min(186, Math.max(textW + 26, textH + 26)));
      w = d;
      h = d;
    }

    nodeMap.set(pn.id, {
      ...pn,
      layer: 0,
      track: 0,
      lines,
      w,
      h,
      x: 0,
      y: 0,
    });
  }

  // 1. 通过 DFS 识别回边以安全打破环路，再计算最长路径拓扑层级
  const adj = new Map<string, string[]>();
  for (const n of parsedNodes) adj.set(n.id, []);
  for (const e of parsedEdges) {
    if (e.from !== e.to) {
      adj.get(e.from)?.push(e.to);
    }
  }

  const visitState = new Map<string, number>(); // 0 未访，1 栈内，2 完成
  const backEdgeSet = new Set<string>();
  const dfsCycle = (u: string): void => {
    visitState.set(u, 1);
    for (const v of adj.get(u) ?? []) {
      const state = visitState.get(v) ?? 0;
      if (state === 1) {
        backEdgeSet.add(`${u}->${v}`);
      } else if (state === 0) {
        dfsCycle(v);
      }
    }
    visitState.set(u, 2);
  };
  for (const n of parsedNodes) {
    if ((visitState.get(n.id) ?? 0) === 0) dfsCycle(n.id);
  }

  const dagOut = new Map<string, string[]>();
  const inDeg = new Map<string, number>();
  for (const n of parsedNodes) {
    dagOut.set(n.id, []);
    inDeg.set(n.id, 0);
  }
  for (const e of parsedEdges) {
    if (e.from === e.to || backEdgeSet.has(`${e.from}->${e.to}`)) continue;
    dagOut.get(e.from)?.push(e.to);
    inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const n of parsedNodes) {
    if ((inDeg.get(n.id) ?? 0) === 0) queue.push(n.id);
  }
  let qIdx = 0;
  while (qIdx < queue.length) {
    const u = queue[qIdx++];
    const uNode = nodeMap.get(u)!;
    for (const v of dagOut.get(u) ?? []) {
      const vNode = nodeMap.get(v)!;
      if (vNode.layer < uNode.layer + 1) {
        vNode.layer = uNode.layer + 1;
      }
      const nextIn = (inDeg.get(v) ?? 0) - 1;
      inDeg.set(v, nextIn);
      if (nextIn === 0) queue.push(v);
    }
  }

  const maxLayer = Array.from(nodeMap.values()).reduce((m, n) => Math.max(m, n.layer), 0);

  // 2. 为存在层跨度重叠的 subgraph 分配互不交叉的独立泳道轨道（顺序分段则共享中轴）
  const sgIntervals: Array<{ id: string; minL: number; maxL: number; order: number; track: number }> = [];
  const sgOrderMap = new Map(parsedSubgraphs.map((sg) => [sg.id, sg.order]));
  const sgBounds = new Map<string, { minL: number; maxL: number }>();

  for (const node of nodeMap.values()) {
    if (!node.subgraphId) continue;
    const b = sgBounds.get(node.subgraphId);
    if (!b) {
      sgBounds.set(node.subgraphId, { minL: node.layer, maxL: node.layer });
    } else {
      b.minL = Math.min(b.minL, node.layer);
      b.maxL = Math.max(b.maxL, node.layer);
    }
  }

  for (const [id, b] of sgBounds.entries()) {
    sgIntervals.push({
      id,
      minL: b.minL,
      maxL: b.maxL,
      order: sgOrderMap.get(id) ?? 0,
      track: 0,
    });
  }
  sgIntervals.sort((a, b) => a.order - b.order || a.minL - b.minL);

  const trackSpans: Array<Array<{ minL: number; maxL: number }>> = [];
  const sgTrackMap = new Map<string, number>();
  for (const sg of sgIntervals) {
    let assigned = -1;
    for (let t = 0; t < trackSpans.length; t += 1) {
      const conflicts = trackSpans[t].some((span) => !(sg.maxL < span.minL || sg.minL > span.maxL));
      if (!conflicts) {
        assigned = t;
        break;
      }
    }
    if (assigned < 0) {
      assigned = trackSpans.length;
      trackSpans.push([]);
    }
    trackSpans[assigned].push({ minL: sg.minL, maxL: sg.maxL });
    sg.track = assigned;
    sgTrackMap.set(sg.id, assigned);
  }

  for (const node of nodeMap.values()) {
    if (node.subgraphId) {
      node.track = sgTrackMap.get(node.subgraphId) ?? 0;
    } else {
      // 未分组节点尽量占用当前层尚未被分组占用的最靠前轨道，避免穿入相邻分组框
      let freeTrack = 0;
      while (
        freeTrack < trackSpans.length &&
        trackSpans[freeTrack].some((span) => node.layer >= span.minL && node.layer <= span.maxL)
      ) {
        freeTrack += 1;
      }
      node.track = freeTrack;
    }
  }

  const maxTrack = Array.from(nodeMap.values()).reduce((m, n) => Math.max(m, n.track), 0);

  // 3. 在各 (layer, track) 桶内做轻量化重心排序，减少跨层连线交叉
  const layerBuckets: LayoutNode[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const n of nodeMap.values()) layerBuckets[n.layer].push(n);
  for (const bucket of layerBuckets) {
    bucket.sort((a, b) => a.track - b.track || a.order - b.order);
  }

  const parentsMap = new Map<string, string[]>();
  for (const n of parsedNodes) parentsMap.set(n.id, []);
  for (const e of parsedEdges) {
    if (e.from !== e.to && !backEdgeSet.has(`${e.from}->${e.to}`)) {
      parentsMap.get(e.to)?.push(e.from);
    }
  }

  const rankInLayer = new Map<string, number>();
  const refreshRanks = () => {
    for (const bucket of layerBuckets) {
      bucket.forEach((n, idx) => rankInLayer.set(n.id, idx));
    }
  };
  refreshRanks();

  for (let pass = 0; pass < 2; pass += 1) {
    for (let l = 1; l <= maxLayer; l += 1) {
      layerBuckets[l].sort((a, b) => {
        if (a.track !== b.track) return a.track - b.track;
        const pa = parentsMap.get(a.id) ?? [];
        const pb = parentsMap.get(b.id) ?? [];
        const avgA = pa.length ? pa.reduce((s, id) => s + (rankInLayer.get(id) ?? 0), 0) / pa.length : a.order;
        const avgB = pb.length ? pb.reduce((s, id) => s + (rankInLayer.get(id) ?? 0), 0) / pb.length : b.order;
        return avgA - avgB || a.order - b.order;
      });
    }
    refreshRanks();
  }

  // 4. 计算主轴层坐标与交叉轴轨道坐标
  const CROSS_GAP = isHorizontal ? 26 : 30;
  const TRACK_GAP = isHorizontal ? 54 : 52;
  const SUBGRAPH_PAD_X = 18;
  const SUBGRAPH_PAD_TOP = 32;
  const SUBGRAPH_PAD_BOTTOM = 14;

  // 检查每层是否有带文本的出发边，动态放大该层后间距防止标签拥挤
  const layerHasLabeledEdge = new Array<boolean>(maxLayer + 1).fill(false);
  for (const e of parsedEdges) {
    if (!e.label) continue;
    const fromN = nodeMap.get(e.from);
    const toN = nodeMap.get(e.to);
    if (fromN && toN && toN.layer > fromN.layer) {
      layerHasLabeledEdge[fromN.layer] = true;
    }
  }

  const layerMainSize = new Array<number>(maxLayer + 1).fill(0);
  const trackHasSubgraph = new Array<boolean>(maxTrack + 1).fill(false);
  for (const n of nodeMap.values()) {
    layerMainSize[n.layer] = Math.max(layerMainSize[n.layer], isHorizontal ? n.w : n.h);
    if (n.subgraphId) trackHasSubgraph[n.track] = true;
  }

  // 判断当前层是否恰好是某个 subgraph 的起始层（仅纵向模式需预留顶部标题高）
  const layerStartsSubgraph = new Array<boolean>(maxLayer + 1).fill(false);
  const layerEndsSubgraph = new Array<boolean>(maxLayer + 1).fill(false);
  if (!isHorizontal) {
    for (const sg of sgIntervals) {
      layerStartsSubgraph[sg.minL] = true;
      layerEndsSubgraph[sg.maxL] = true;
    }
  }

  const layerStartPos = new Array<number>(maxLayer + 1).fill(0);
  let cursorMain = 32;
  for (let l = 0; l <= maxLayer; l += 1) {
    if (l > 0) {
      const baseGap = isHorizontal
        ? layerHasLabeledEdge[l - 1]
          ? 86
          : 58
        : layerHasLabeledEdge[l - 1]
          ? 64
          : 48;
      const sgExtra =
        (!isHorizontal && (layerStartsSubgraph[l] || layerEndsSubgraph[l - 1]) ? 26 : 0) +
        (isHorizontal && sgIntervals.length > 0 ? 12 : 0);
      cursorMain += baseGap + sgExtra;
    } else if (!isHorizontal && layerStartsSubgraph[0]) {
      cursorMain += SUBGRAPH_PAD_TOP;
    }
    layerStartPos[l] = cursorMain;
    cursorMain += layerMainSize[l];
  }
  const totalMain = cursorMain + 32 + (!isHorizontal && layerEndsSubgraph[maxLayer] ? SUBGRAPH_PAD_BOTTOM : 0);

  // 计算每条轨道在交叉轴上所需的最大宽度/高度
  const trackCrossSize = new Array<number>(maxTrack + 1).fill(0);
  for (let l = 0; l <= maxLayer; l += 1) {
    const byTrack = new Map<number, LayoutNode[]>();
    for (const n of layerBuckets[l]) {
      const list = byTrack.get(n.track) ?? [];
      list.push(n);
      byTrack.set(n.track, list);
    }
    for (const [t, list] of byTrack.entries()) {
      const sumCross =
        list.reduce((s, n) => s + (isHorizontal ? n.h : n.w), 0) + Math.max(0, list.length - 1) * CROSS_GAP;
      trackCrossSize[t] = Math.max(trackCrossSize[t], sumCross);
    }
  }

  const trackStartCross = new Array<number>(maxTrack + 1).fill(0);
  let cursorCross = 32 + (isHorizontal && trackHasSubgraph[0] ? SUBGRAPH_PAD_TOP : 0);
  for (let t = 0; t <= maxTrack; t += 1) {
    if (t > 0) {
      const extraTop = isHorizontal && trackHasSubgraph[t] ? SUBGRAPH_PAD_TOP : 0;
      const extraPrevBottom = isHorizontal && trackHasSubgraph[t - 1] ? SUBGRAPH_PAD_BOTTOM : 0;
      cursorCross += TRACK_GAP + extraTop + extraPrevBottom;
    }
    trackStartCross[t] = cursorCross;
    cursorCross += trackCrossSize[t];
  }
  const totalCross = cursorCross + 32 + (isHorizontal && trackHasSubgraph[maxTrack] ? SUBGRAPH_PAD_BOTTOM : 0);

  // 放置全部节点
  for (let l = 0; l <= maxLayer; l += 1) {
    const byTrack = new Map<number, LayoutNode[]>();
    for (const n of layerBuckets[l]) {
      const list = byTrack.get(n.track) ?? [];
      list.push(n);
      byTrack.set(n.track, list);
    }
    for (const [t, list] of byTrack.entries()) {
      const usedCross =
        list.reduce((s, n) => s + (isHorizontal ? n.h : n.w), 0) + Math.max(0, list.length - 1) * CROSS_GAP;
      let crossPos = trackStartCross[t] + (trackCrossSize[t] - usedCross) / 2;
      for (const n of list) {
        if (isHorizontal) {
          n.x = layerStartPos[l] + (layerMainSize[l] - n.w) / 2;
          n.y = crossPos;
          crossPos += n.h + CROSS_GAP;
        } else {
          n.x = crossPos;
          n.y = layerStartPos[l] + (layerMainSize[l] - n.h) / 2;
          crossPos += n.w + CROSS_GAP;
        }
      }
    }
  }

  let worldW = isHorizontal ? totalMain : totalCross;
  let worldH = isHorizontal ? totalCross : totalMain;

  // 若方向为 RL 或 BT，对节点坐标执行对称镜像
  if (direction === 'RL') {
    for (const n of nodeMap.values()) {
      n.x = worldW - n.x - n.w;
    }
  } else if (direction === 'BT') {
    for (const n of nodeMap.values()) {
      n.y = worldH - n.y - n.h;
    }
  }

  // 5. 计算非空 subgraph 包围盒
  const subgraphBoxes: SubgraphBox[] = [];
  for (const sg of parsedSubgraphs) {
    const members = Array.from(nodeMap.values()).filter((n) => n.subgraphId === sg.id);
    if (members.length === 0) continue;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const m of members) {
      minX = Math.min(minX, m.x);
      minY = Math.min(minY, m.y);
      maxX = Math.max(maxX, m.x + m.w);
      maxY = Math.max(maxY, m.y + m.h);
    }
    subgraphBoxes.push({
      id: sg.id,
      title: sg.title,
      x: minX - SUBGRAPH_PAD_X,
      y: minY - SUBGRAPH_PAD_TOP,
      w: maxX - minX + SUBGRAPH_PAD_X * 2,
      h: maxY - minY + SUBGRAPH_PAD_TOP + SUBGRAPH_PAD_BOTTOM,
    });
  }

  // 重新收敛整体外框，确保任意方向的 subgraph 留白与自环连线都不会被裁切
  let boundMinX = 0;
  let boundMinY = 0;
  let boundMaxX = worldW;
  let boundMaxY = worldH;
  for (const box of subgraphBoxes) {
    boundMinX = Math.min(boundMinX, box.x - 16);
    boundMinY = Math.min(boundMinY, box.y - 16);
    boundMaxX = Math.max(boundMaxX, box.x + box.w + 16);
    boundMaxY = Math.max(boundMaxY, box.y + box.h + 16);
  }
  for (const n of nodeMap.values()) {
    boundMinX = Math.min(boundMinX, n.x - 24);
    boundMinY = Math.min(boundMinY, n.y - 24);
    boundMaxX = Math.max(boundMaxX, n.x + n.w + 36);
    boundMaxY = Math.max(boundMaxY, n.y + n.h + 36);
  }
  const viewW = Math.ceil(boundMaxX - boundMinX);
  const viewH = Math.ceil(boundMaxY - boundMinY);

  // 6. 构建矢量 SVG（严格纯 DOM + CSS 主题变量，天然适配浅/深双主题）
  const svg = svgEl('svg', {
    class: 'md-mermaid-svg',
    viewBox: `${Math.floor(boundMinX)} ${Math.floor(boundMinY)} ${viewW} ${viewH}`,
    width: viewW,
    height: viewH,
    role: 'img',
    'aria-label': `Mermaid 流程图 (${direction})`,
  });
  svg.style.display = 'block';
  svg.style.margin = '0 auto';
  svg.style.maxWidth = '100%';
  svg.style.minWidth = `${Math.min(viewW, Math.round(viewW * 0.65))}px`;
  svg.style.height = 'auto';

  const defs = svgEl('defs');
  const arrowId = `ml-arrow-${uid}`;
  const arrowThickId = `ml-arrow-thick-${uid}`;
  const buildMarker = (id: string, color: string) => {
    const marker = svgEl('marker', {
      id,
      viewBox: '0 0 10 10',
      refX: 8.5,
      refY: 5,
      markerWidth: 6.5,
      markerHeight: 6.5,
      orient: 'auto-start-reverse',
    });
    marker.appendChild(svgEl('path', { d: 'M 0 1.4 L 9 5 L 0 8.6 z', fill: color }));
    return marker;
  };
  defs.append(
    buildMarker(arrowId, 'var(--edge-stroke, #94a3b8)'),
    buildMarker(arrowThickId, 'var(--fg-accent, #2563eb)'),
  );
  svg.appendChild(defs);

  const subgraphLayer = svgEl('g', { class: 'md-mermaid-subgraphs' });
  const edgeLayer = svgEl('g', { class: 'md-mermaid-edges' });
  const edgeLabelLayer = svgEl('g', { class: 'md-mermaid-edge-labels' });
  const nodeLayer = svgEl('g', { class: 'md-mermaid-nodes' });
  svg.append(subgraphLayer, edgeLayer, edgeLabelLayer, nodeLayer);

  // 6.1 绘制 subgraph 分组框
  for (const box of subgraphBoxes) {
    const g = svgEl('g', { class: 'md-mermaid-subgraph' });
    g.appendChild(
      svgEl('rect', {
        x: box.x,
        y: box.y,
        width: box.w,
        height: box.h,
        rx: 10,
        fill: 'var(--bg-elevated, #f8fafc)',
        'fill-opacity': '0.72',
        stroke: 'var(--border-strong, #cbd5e1)',
        'stroke-width': 1.25,
        'stroke-dasharray': '5 4',
      }),
    );
    const titleEl = svgEl('text', {
      x: box.x + 12,
      y: box.y + 20,
      fill: 'var(--fg-secondary, #475569)',
      'font-size': 12,
      'font-weight': 600,
      'font-family': 'var(--font-sans, sans-serif)',
    });
    titleEl.textContent = box.title;
    g.appendChild(titleEl);
    subgraphLayer.appendChild(g);
  }

  // 6.2 绘制连线与胶囊标签
  const pairSeen = new Map<string, number>();
  for (const edge of parsedEdges) {
    const u = nodeMap.get(edge.from);
    const v = nodeMap.get(edge.to);
    if (!u || !v) continue;

    const pairKey = `${u.id}->${v.id}`;
    const dupIndex = pairSeen.get(pairKey) ?? 0;
    pairSeen.set(pairKey, dupIndex + 1);

    let d = '';
    let labelX = 0;
    let labelY = 0;

    if (u.id === v.id) {
      // 自环边：从右侧拱出回到顶部/右侧
      const sx = u.x + u.w;
      const sy = u.y + u.h * 0.35;
      const tx = u.x + u.w * 0.72;
      const ty = u.y;
      const loopR = 26 + dupIndex * 12;
      d = `M ${sx} ${sy} C ${sx + loopR} ${sy}, ${tx + loopR} ${ty - loopR}, ${tx} ${ty}`;
      labelX = sx + loopR * 0.75;
      labelY = ty - loopR * 0.35;
    } else {
      const forwardInFlow =
        direction === 'LR'
          ? v.x >= u.x + u.w - 4
          : direction === 'RL'
            ? v.x + v.w <= u.x + 4
            : direction === 'BT'
              ? v.y + v.h <= u.y + 4
              : v.y >= u.y + u.h - 4;

      let sx = 0;
      let sy = 0;
      let tx = 0;
      let ty = 0;
      let c1x = 0;
      let c1y = 0;
      let c2x = 0;
      let c2y = 0;

      if (isHorizontal) {
        const goRight = direction === 'LR' ? forwardInFlow : !forwardInFlow;
        const sameLayer = u.layer === v.layer;
        if (sameLayer) {
          const goDown = v.y >= u.y;
          sx = u.x + u.w / 2;
          sy = goDown ? u.y + u.h : u.y;
          tx = v.x + v.w / 2;
          ty = goDown ? v.y : v.y + v.h;
          const arc = 28 + dupIndex * 14;
          c1x = sx + arc;
          c1y = (sy + ty) / 2;
          c2x = tx + arc;
          c2y = (sy + ty) / 2;
        } else if (forwardInFlow) {
          sx = goRight ? u.x + u.w : u.x;
          sy = u.y + u.h / 2;
          tx = goRight ? v.x : v.x + v.w;
          ty = v.y + v.h / 2;
          const span = Math.max(28, Math.abs(tx - sx) * 0.48);
          const dirSign = goRight ? 1 : -1;
          const dupOffset = dupIndex > 0 ? (dupIndex % 2 === 1 ? 1 : -1) * Math.ceil(dupIndex / 2) * 18 : 0;
          c1x = sx + dirSign * span;
          c1y = sy + dupOffset;
          c2x = tx - dirSign * span;
          c2y = ty + dupOffset;
        } else {
          // 跨层回边：从节点上/下边界温和绕弧，避免穿过中间卡片
          const topArc = u.y <= v.y;
          sx = u.x + u.w / 2;
          sy = topArc ? u.y : u.y + u.h;
          tx = v.x + v.w / 2;
          ty = topArc ? v.y : v.y + v.h;
          const bow = (topArc ? -1 : 1) * (34 + dupIndex * 14);
          c1x = sx;
          c1y = sy + bow;
          c2x = tx;
          c2y = ty + bow;
        }
      } else {
        const goDown = direction === 'BT' ? !forwardInFlow : forwardInFlow;
        const sameLayer = u.layer === v.layer;
        if (sameLayer) {
          const goRight = v.x >= u.x;
          sx = goRight ? u.x + u.w : u.x;
          sy = u.y + u.h / 2;
          tx = goRight ? v.x : v.x + v.w;
          ty = v.y + v.h / 2;
          const arc = 24 + dupIndex * 14;
          c1x = (sx + tx) / 2;
          c1y = sy - arc;
          c2x = (sx + tx) / 2;
          c2y = ty - arc;
        } else if (forwardInFlow) {
          sx = u.x + u.w / 2;
          sy = goDown ? u.y + u.h : u.y;
          tx = v.x + v.w / 2;
          ty = goDown ? v.y : v.y + v.h;
          const span = Math.max(24, Math.abs(ty - sy) * 0.48);
          const dirSign = goDown ? 1 : -1;
          const dupOffset = dupIndex > 0 ? (dupIndex % 2 === 1 ? 1 : -1) * Math.ceil(dupIndex / 2) * 18 : 0;
          c1x = sx + dupOffset;
          c1y = sy + dirSign * span;
          c2x = tx + dupOffset;
          c2y = ty - dirSign * span;
        } else {
          const leftArc = u.x <= v.x;
          sx = leftArc ? u.x : u.x + u.w;
          sy = u.y + u.h / 2;
          tx = leftArc ? v.x : v.x + v.w;
          ty = v.y + v.h / 2;
          const bow = (leftArc ? -1 : 1) * (34 + dupIndex * 14);
          c1x = sx + bow;
          c1y = sy;
          c2x = tx + bow;
          c2y = ty;
        }
      }

      d = `M ${sx} ${sy} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${tx} ${ty}`;
      // 三次贝塞尔曲线 t=0.5 处的中点坐标，用于稳妥放置连线文字标签
      labelX = 0.125 * sx + 0.375 * c1x + 0.375 * c2x + 0.125 * tx;
      labelY = 0.125 * sy + 0.375 * c1y + 0.375 * c2y + 0.125 * ty;
    }

    const isThick = edge.style === 'thick';
    const pathAttrs: Record<string, string | number> = {
      d,
      fill: 'none',
      stroke: isThick ? 'var(--fg-accent, #2563eb)' : 'var(--edge-stroke, #94a3b8)',
      'stroke-width': isThick ? 2.5 : 1.65,
      'stroke-linecap': 'round',
    };
    if (edge.style === 'dotted') {
      pathAttrs['stroke-dasharray'] = '5 4';
    }
    if (edge.arrow) {
      pathAttrs['marker-end'] = `url(#${isThick ? arrowThickId : arrowId})`;
    }
    if (edge.bidirectional) {
      pathAttrs['marker-start'] = `url(#${isThick ? arrowThickId : arrowId})`;
    }
    edgeLayer.appendChild(svgEl('path', pathAttrs));

    if (edge.label) {
      const units = visualWidthUnits(edge.label);
      const pillW = Math.max(26, Math.round(units * 6.5 + 16));
      const pillH = 20;
      const labelGroup = svgEl('g', { class: 'md-mermaid-edge-label' });
      labelGroup.appendChild(
        svgEl('rect', {
          x: labelX - pillW / 2,
          y: labelY - pillH / 2,
          width: pillW,
          height: pillH,
          rx: 999,
          fill: 'var(--bg-elevated, #f8fafc)',
          stroke: 'var(--border-subtle, #cbd5e1)',
          'stroke-width': 1,
        }),
      );
      const labelText = svgEl('text', {
        x: labelX,
        y: labelY + 3.5,
        'text-anchor': 'middle',
        fill: 'var(--fg-secondary, #475569)',
        'font-size': 11,
        'font-weight': 500,
        'font-family': 'var(--font-sans, sans-serif)',
      });
      labelText.textContent = edge.label;
      labelGroup.appendChild(labelText);
      edgeLabelLayer.appendChild(labelGroup);
    }
  }

  // 6.3 绘制各类型节点图形与居中多行文本
  for (const node of nodeMap.values()) {
    const g = svgEl('g', { class: `md-mermaid-node md-mermaid-shape-${node.shape}` });
    const titleTooltip = svgEl('title');
    titleTooltip.textContent = node.label;
    g.appendChild(titleTooltip);

    const isAccentShape = node.shape === 'diamond' || node.shape === 'stadium' || node.shape === 'circle';
    const baseFill = 'var(--node-card-bg, #ffffff)';
    const baseStroke = isAccentShape
      ? 'var(--fg-accent, #2563eb)'
      : 'var(--node-card-stroke, #dbe3ee)';

    if (node.shape === 'diamond') {
      const cx = node.x + node.w / 2;
      const cy = node.y + node.h / 2;
      const pts = `${cx},${node.y} ${node.x + node.w},${cy} ${cx},${node.y + node.h} ${node.x},${cy}`;
      g.appendChild(
        svgEl('polygon', {
          points: pts,
          fill: baseFill,
          stroke: baseStroke,
          'stroke-width': 1.5,
          'stroke-linejoin': 'round',
        }),
      );
    } else if (node.shape === 'circle') {
      const r = Math.min(node.w, node.h) / 2;
      g.appendChild(
        svgEl('circle', {
          cx: node.x + node.w / 2,
          cy: node.y + node.h / 2,
          r,
          fill: baseFill,
          stroke: baseStroke,
          'stroke-width': 1.6,
        }),
      );
    } else {
      const rx = node.shape === 'stadium' ? Math.round(node.h / 2) : node.shape === 'round' ? 10 : 6;
      g.appendChild(
        svgEl('rect', {
          x: node.x,
          y: node.y,
          width: node.w,
          height: node.h,
          rx,
          fill: baseFill,
          stroke: baseStroke,
          'stroke-width': 1.5,
        }),
      );
      if (node.shape === 'subroutine') {
        // 子流程双竖线装饰
        g.appendChild(
          svgEl('line', {
            x1: node.x + 8,
            y1: node.y,
            x2: node.x + 8,
            y2: node.y + node.h,
            stroke: baseStroke,
            'stroke-width': 1.25,
          }),
        );
        g.appendChild(
          svgEl('line', {
            x1: node.x + node.w - 8,
            y1: node.y,
            x2: node.x + node.w - 8,
            y2: node.y + node.h,
            stroke: baseStroke,
            'stroke-width': 1.25,
          }),
        );
      }
    }

    const textEl = svgEl('text', {
      x: node.x + node.w / 2,
      y: node.y + node.h / 2,
      'text-anchor': 'middle',
      fill: 'var(--fg-primary, #0f172a)',
      'font-size': 12.5,
      'font-weight': 500,
      'font-family': 'var(--font-sans, sans-serif)',
    });
    const lineHeight = 17;
    const firstDy = -((node.lines.length - 1) * lineHeight) / 2 + 4;
    node.lines.forEach((line, idx) => {
      const tspan = svgEl('tspan', {
        x: node.x + node.w / 2,
        dy: idx === 0 ? firstDy : lineHeight,
      });
      tspan.textContent = line;
      textEl.appendChild(tspan);
    });
    g.appendChild(textEl);
    nodeLayer.appendChild(g);
  }

  return svg;
}

/**
 * 轻量 Mermaid 解析与 SVG 渲染器（零新依赖，纯 DOM createElementNS）：
 * 1. 支持 flowchart / graph（TD/TB/LR/RL/BT）、6 种常用节点形状、多种连线与标签、单层 subgraph；
 * 2. 对 sequenceDiagram / gantt / erDiagram / classDiagram 等不支持语法安全返回 { supported: false, diagramType }，绝不乱画错图。
 */
export function renderMermaidLite(source: string): MermaidLiteResult {
  const statements = extractStatements(source);
  if (statements.length === 0) {
    return { supported: false, diagramType: 'mermaid', reason: 'empty' };
  }

  const header = detectFlowchartHeader(statements[0]);
  if (!header.supported) {
    return { supported: false, diagramType: header.diagramType, reason: 'unsupported-diagram' };
  }

  let direction = header.direction;
  const nodes = new Map<string, ParsedNode>();
  const edges: ParsedEdge[] = [];
  const subgraphs: ParsedSubgraph[] = [];
  const subgraphStack: string[] = [];
  let nodeSeq = 0;
  let sgSeq = 0;

  const ensureNode = (token: { id: string; label?: string; shape?: MermaidNodeShape }): void => {
    const activeSg = subgraphStack.length > 0 ? subgraphStack[0] : undefined;
    const existing = nodes.get(token.id);
    if (existing) {
      if (token.shape && token.label !== undefined) {
        existing.shape = token.shape;
        existing.label = token.label;
        existing.explicit = true;
      }
      if (!existing.subgraphId && activeSg) {
        existing.subgraphId = activeSg;
      }
      return;
    }

    nodes.set(token.id, {
      id: token.id,
      label: token.label !== undefined ? token.label : token.id,
      shape: token.shape ?? 'rect',
      explicit: Boolean(token.shape),
      subgraphId: activeSg,
      order: nodeSeq++,
    });
  };

  for (let i = 1; i < statements.length; i += 1) {
    const stmt = statements[i].trim();
    if (!stmt) continue;

    if (/^end$/i.test(stmt)) {
      if (subgraphStack.length === 0) {
        return { supported: false, diagramType: header.diagramType, reason: 'unmatched-end' };
      }
      subgraphStack.pop();
      continue;
    }

    const sgMatch = /^subgraph\s+([\s\S]+)$/i.exec(stmt);
    if (sgMatch) {
      sgSeq += 1;
      const parsedSg = parseSubgraphHeader(sgMatch[1], sgSeq);
      if (!parsedSg) {
        return { supported: false, diagramType: header.diagramType, reason: 'invalid-subgraph' };
      }
      // 仅收集单层顶级 subgraph 分组框，嵌套时合并入当前外层分组
      if (subgraphStack.length === 0) {
        subgraphs.push({ id: parsedSg.id, title: parsedSg.title, order: subgraphs.length });
      }
      subgraphStack.push(subgraphStack.length === 0 ? parsedSg.id : subgraphStack[0]);
      continue;
    }

    const dirMatch = /^direction\s+(TD|TB|LR|RL|BT)$/i.exec(stmt);
    if (dirMatch) {
      if (subgraphStack.length === 0) {
        direction = dirMatch[1].toUpperCase() as MermaidDirection;
      }
      continue;
    }

    // 安全忽略纯样式/无障碍/点击指令，避免打断流程图渲染
    if (/^(?:classDef|class|style|linkStyle|click|accTitle|accDescr)\b/i.test(stmt)) {
      continue;
    }

    // 解析单节点声明或链式连线语句（支持 A --> B --> C 与 A & B --> C）
    const firstGroup = readNodeGroup(stmt, 0);
    if (!firstGroup) {
      return { supported: false, diagramType: header.diagramType, reason: 'syntax-error' };
    }
    firstGroup.nodes.forEach(ensureNode);

    let pos = firstGroup.nextPos;
    let prevGroup = firstGroup.nodes;

    while (pos < stmt.length) {
      while (pos < stmt.length && /\s/.test(stmt[pos])) pos += 1;
      if (pos >= stmt.length) break;

      const op = readEdgeOperator(stmt, pos);
      if (!op) {
        return { supported: false, diagramType: header.diagramType, reason: 'syntax-error' };
      }
      const nextGroup = readNodeGroup(stmt, op.nextPos);
      if (!nextGroup) {
        return { supported: false, diagramType: header.diagramType, reason: 'syntax-error' };
      }
      nextGroup.nodes.forEach(ensureNode);

      for (const u of prevGroup) {
        for (const v of nextGroup.nodes) {
          edges.push({
            from: u.id,
            to: v.id,
            label: op.label,
            style: op.style,
            arrow: op.arrow,
            bidirectional: op.bidirectional,
          });
        }
      }

      prevGroup = nextGroup.nodes;
      pos = nextGroup.nextPos;
    }

    if (nodes.size > MAX_NODES || edges.length > MAX_EDGES) {
      return { supported: false, diagramType: header.diagramType, reason: 'too-complex' };
    }
  }

  if (nodes.size === 0 || subgraphStack.length > 0) {
    return { supported: false, diagramType: header.diagramType, reason: 'empty-or-unclosed' };
  }

  const svg = buildFlowchartSvg(direction, Array.from(nodes.values()), edges, subgraphs);
  return {
    supported: true,
    diagramType: header.diagramType,
    svg,
    nodeCount: nodes.size,
    edgeCount: edges.length,
  };
}
