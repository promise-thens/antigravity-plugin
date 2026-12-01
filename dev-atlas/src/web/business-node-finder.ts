import type { BusinessFlow } from '../shared/protocol.js';

/** 通用节点查找条目，供功能路线与业务路线画布复用 */
export interface FinderItem<TMeta = unknown> {
  /** 节点唯一 ID */
  id: string;
  /** 下拉列表展示的主标题 */
  title: string;
  /** 标题下方展示的路径或上下文副标题 */
  context: string;
  /** 可选检索扩展文本（未提供时默认仅匹配 title） */
  searchText?: string;
  /** 可选右侧分类/阶段角标文案 */
  badge?: string;
  /** 可选透传元数据（如功能路线的祖先节点 ID 列表） */
  meta?: TMeta;
}

/** NodeFinder 构造配置项 */
export interface NodeFinderOptions<TItem extends FinderItem = FinderItem> {
  /** DOM ID 前缀（自动绑定 #prefix-finder / #prefix-query / #prefix-popup 等节点） */
  idPrefix?: string;
  /** 或直接传入宿主容器元素（未传 idPrefix 时在容器内按结构查找） */
  container?: HTMLElement;
  /** 可选覆写输入框占位文本 */
  placeholder?: string;
  /** 可选覆写输入框无障碍标签 */
  ariaLabel?: string;
  /** 无匹配结果时的提示文本 */
  emptyText?: string;
  /** 计数条目的单位后缀（如「个节点」「个环节」） */
  unitLabel?: string;
  /** 是否允许空关键字点击或按 ↓ 展开全部可选项（默认 false） */
  openOnEmpty?: boolean;
  /** 选中条目时的回调 */
  onPick: (item: TItem) => void;
}

/** 功能路线节点检索命中结构（保持与 atlas-controller.ts 既有调用完全兼容） */
export interface NodeHit {
  id: string;
  title: string;
  context: string;
  ancestors: string[];
}

const PAGE_SIZE = 10;

/** 从业务功能路线提取名称和所属路径，折叠的步骤也参与查询，无需提前生成 SVG 节点。 */
function indexBusinessFlowNodes(project: string, flows: BusinessFlow[]): FinderItem<string[]>[] {
  const nodes: FinderItem<string[]>[] = [
    { id: 'root', title: project, context: '项目', badge: '项目', meta: [] },
  ];
  const domains = new Set<string>();
  for (const flow of flows) {
    const path = flow.domainPath?.length ? flow.domainPath : ['未分组业务'];
    const ancestors: string[] = [];
    for (const [i, title] of path.entries()) {
      const id = 'domain:' + path.slice(0, i + 1).join('/');
      if (!domains.has(id)) {
        const parent = path.slice(0, i).join(' › ') || project;
        nodes.push({
          id,
          title,
          context: '模块 · ' + parent,
          badge: '模块',
          meta: [...ancestors],
        });
        domains.add(id);
      }
      ancestors.push(id);
    }
    const id = 'flow:' + flow.id;
    const parent = path.join(' › ');
    const isOutline =
      flow.detailLevel === 'outline' || (!flow.detailLevel && flow.steps.length === 0);
    nodes.push({
      id,
      title: flow.title,
      context: parent,
      badge: isOutline ? '待深挖' : '功能',
      meta: ancestors,
    });
    const stepAncestors = [...ancestors, id];
    flow.steps.forEach((step, i) => {
      nodes.push({
        id: 'step:' + flow.id + ':' + step.id,
        title: step.title,
        context: `${parent} › ${flow.title}`,
        badge: `步骤 ${i + 1}`,
        meta: stepAncestors,
      });
    });
  }
  return nodes;
}

/** 解析查找器所需的全部 DOM 元素（支持 ID 前缀模式与容器内查找模式） */
function resolveFinderElements(options: NodeFinderOptions<any>) {
  const { idPrefix, container } = options;
  if (idPrefix) {
    const host = document.getElementById(`${idPrefix}-finder`);
    const input = document.getElementById(`${idPrefix}-query`) as HTMLInputElement | null;
    const popup = document.getElementById(`${idPrefix}-popup`);
    const list = document.getElementById(`${idPrefix}-options`);
    const count = document.getElementById(`${idPrefix}-count`);
    const prev = document.getElementById(`${idPrefix}-prev`) as HTMLButtonElement | null;
    const next = document.getElementById(`${idPrefix}-next`) as HTMLButtonElement | null;
    if (!host || !input || !popup || !list || !count || !prev || !next) {
      throw new Error(`节点查找器缺少必需的 DOM 元素（前缀: ${idPrefix}）`);
    }
    return { host, input, popup, list, count, prev, next, optionPrefix: `${idPrefix}-option-` };
  }

  if (container) {
    const host = container;
    const input = container.querySelector<HTMLInputElement>('input[role="combobox"], input');
    const popup = container.querySelector<HTMLElement>('.node-finder-popup, .biz-node-popup');
    const list = container.querySelector<HTMLElement>('[role="listbox"]');
    const count = container.querySelector<HTMLElement>('[role="status"]');
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
    const prev = buttons[0] ?? null;
    const next = buttons[1] ?? null;
    if (!input || !popup || !list || !count || !prev || !next) {
      throw new Error('节点查找器容器内缺少必需的子元素');
    }
    const optionPrefix = `${host.id || 'node-finder'}-option-`;
    return { host, input, popup, list, count, prev, next, optionPrefix };
  }

  throw new Error('NodeFinder 必须提供 idPrefix 或 container 配置');
}

/**
 * 通用画布本地节点查找器（combobox + listbox 浮层）：
 * 支持增量分页（每页 10 条）、键盘 ↑/↓/PageUp/PageDown/Enter/Esc、
 * 中文输入法组合态保护、鼠标防失焦保护与仅限列表内部的滚动定位。
 */
export class NodeFinder<TItem extends FinderItem = FinderItem> {
  private readonly host: HTMLElement;
  private readonly input: HTMLInputElement;
  private readonly popup: HTMLElement;
  private readonly list: HTMLElement;
  private readonly count: HTMLElement;
  private readonly prev: HTMLButtonElement;
  private readonly next: HTMLButtonElement;
  private readonly optionPrefix: string;
  private readonly emptyText: string;
  private readonly unitLabel: string;
  private readonly openOnEmpty: boolean;
  private readonly onPick: (item: TItem) => void;

  private visible = false;
  private items?: TItem[];
  private provider?: () => TItem[];
  private hits: TItem[] = [];
  private active = 0;
  private composing = false;

  constructor(options: NodeFinderOptions<TItem>) {
    const els = resolveFinderElements(options);
    this.host = els.host;
    this.input = els.input;
    this.popup = els.popup;
    this.list = els.list;
    this.count = els.count;
    this.prev = els.prev;
    this.next = els.next;
    this.optionPrefix = els.optionPrefix;

    this.emptyText = options.emptyText ?? '没有找到匹配的节点';
    this.unitLabel = options.unitLabel ?? '个节点';
    this.openOnEmpty = Boolean(options.openOnEmpty);
    this.onPick = options.onPick;

    if (options.placeholder) {
      this.input.placeholder = options.placeholder;
    }
    if (options.ariaLabel) {
      this.input.setAttribute('aria-label', options.ariaLabel);
    }

    this.bindEvents();
  }

  /** 直接设置待检索条目列表（适用于业务路线单次流程节点数量轻量的场景） */
  setItems(items: TItem[], opts: { visible?: boolean; resetQuery?: boolean } = {}): void {
    this.items = items;
    this.provider = undefined;
    this.applyVisibility(opts.visible ?? items.length > 0, opts.resetQuery ?? false);
  }

  /** 延迟构建索引源（仅在用户真正触发查找时再展开海量业务树，节省切换开销） */
  setLazySource(
    visible: boolean,
    builder: () => TItem[],
    opts: { resetQuery?: boolean } = {},
  ): void {
    this.items = undefined;
    this.provider = builder;
    this.applyVisibility(visible, opts.resetQuery ?? false);
  }

  private applyVisibility(visible: boolean, resetQuery: boolean): void {
    this.visible = visible;
    this.hits = [];
    this.host.hidden = !visible;

    if (!visible) {
      this.input.value = '';
      this.close();
      return;
    }

    if (resetQuery) {
      this.input.value = '';
      this.close();
      return;
    }

    if (!this.popup.hidden) {
      this.search();
    }
  }

  private bindEvents(): void {
    // 保护中文拼音等输入法组合期间不提前触发搜索与回车误选
    this.input.addEventListener('compositionstart', () => {
      this.composing = true;
    });
    this.input.addEventListener('compositionend', () => {
      this.composing = false;
      this.search();
    });
    this.input.addEventListener('input', (e) => {
      if (this.composing || (e as InputEvent).isComposing) return;
      this.search();
    });

    // Tab 聚焦仅在已有关键字时自动重开面板；鼠标点击输入栏在允许空查询浏览时直接展开全部节点
    this.input.addEventListener('focus', () => {
      if (this.popup.hidden && this.input.value.trim()) {
        this.search();
      }
    });
    this.input.addEventListener('click', () => {
      if (this.popup.hidden && (this.input.value.trim() || this.openOnEmpty)) {
        this.search();
      }
    });
    this.input.addEventListener('blur', () => this.close());

    // 鼠标点击候选列表或翻页按钮时阻止抢占焦点，保证输入框不因 blur 提前收起
    this.popup.addEventListener('mousedown', (e) => e.preventDefault());
    this.prev.addEventListener('click', () => this.showPage((this.page - 1) * PAGE_SIZE));
    this.next.addEventListener('click', () => this.showPage((this.page + 1) * PAGE_SIZE));

    this.input.addEventListener('keydown', (e) => {
      if (this.composing || e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (!this.popup.hidden) {
          e.preventDefault();
          this.close();
        } else if (this.input.value) {
          e.preventDefault();
          this.input.value = '';
          this.hits = [];
        }
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!this.input.value.trim() && !this.openOnEmpty) return;
        e.preventDefault();
        if (this.popup.hidden) {
          this.search();
        } else if (this.hits.length) {
          this.showPage(this.active + (e.key === 'ArrowDown' ? 1 : -1));
        }
      } else if (e.key === 'PageDown' || e.key === 'PageUp') {
        if (!this.popup.hidden && this.hits.length > PAGE_SIZE) {
          e.preventDefault();
          const delta = e.key === 'PageDown' ? 1 : -1;
          this.showPage((this.page + delta) * PAGE_SIZE);
        }
      } else if (e.key === 'Enter' && !this.popup.hidden && this.hits.length) {
        e.preventDefault();
        this.pick(this.hits[this.active]);
      }
    });
  }

  private search(): void {
    if (!this.visible) return this.close();
    const rawQuery = this.input.value.trim().toLowerCase();
    if (!rawQuery && !this.openOnEmpty) return this.close();

    this.items ??= this.provider ? this.provider() : [];

    if (!rawQuery) {
      this.hits = [...this.items];
    } else {
      const terms = rawQuery.split(/\s+/).filter(Boolean);
      const scored: Array<{ item: TItem; rank: number; order: number }> = [];
      this.items.forEach((item, order) => {
        const titleLower = item.title.toLowerCase();
        const contextLower = item.context.toLowerCase();
        const searchSource = (item.searchText ?? item.title).toLowerCase();
        if (!terms.every((t) => searchSource.includes(t))) return;

        // 优先排序：标题前缀命中 > 标题包含命中 > 上下文包含命中 > 扩展语义命中
        let rank = 3;
        if (titleLower.startsWith(rawQuery)) rank = 0;
        else if (titleLower.includes(rawQuery)) rank = 1;
        else if (contextLower.includes(rawQuery)) rank = 2;
        scored.push({ item, rank, order });
      });
      scored.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.order - b.order));
      this.hits = scored.map((s) => s.item);
    }

    this.popup.hidden = false;
    this.input.setAttribute('aria-expanded', 'true');
    this.showPage(0);
  }

  private get page(): number {
    return Math.floor(this.active / PAGE_SIZE);
  }

  private showPage(active: number): void {
    this.active = Math.max(0, Math.min(active, this.hits.length - 1));
    const start = this.page * PAGE_SIZE;
    const end = Math.min(start + PAGE_SIZE, this.hits.length);

    this.count.textContent = end
      ? `${start + 1}–${end} / ${this.hits.length} ${this.unitLabel}`
      : this.emptyText;
    this.prev.hidden = this.next.hidden = this.hits.length <= PAGE_SIZE;
    this.prev.disabled = start === 0;
    this.next.disabled = end === this.hits.length;
    this.list.replaceChildren();
    this.input.removeAttribute('aria-activedescendant');

    if (this.hits.length === 0) {
      const emptyEl = document.createElement('div');
      emptyEl.className = 'node-finder-empty';
      emptyEl.textContent = this.emptyText;
      this.list.append(emptyEl);
      return;
    }

    for (let i = start; i < end; i++) {
      const hit = this.hits[i];
      const row = document.createElement('div');
      row.className = 'node-finder-option biz-node-option';
      row.id = `${this.optionPrefix}${i}`;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(i === this.active));

      const head = document.createElement('div');
      head.className = 'node-finder-option-head';
      const titleEl = document.createElement('span');
      titleEl.className = 'node-finder-option-title';
      titleEl.textContent = hit.title;
      head.appendChild(titleEl);

      if (hit.badge) {
        const badgeEl = document.createElement('span');
        badgeEl.className = 'node-finder-option-badge';
        badgeEl.textContent = hit.badge;
        head.appendChild(badgeEl);
      }

      const path = document.createElement('small');
      path.className = 'node-finder-option-ctx';
      path.textContent = hit.context;
      row.append(head, path);

      row.addEventListener('click', () => this.pick(hit));
      this.list.append(row);
    }

    const selected = this.list.children[this.active - start] as HTMLElement | undefined;
    if (selected) {
      this.input.setAttribute('aria-activedescendant', selected.id);
      // 仅调整候选列表自身 scrollTop，避免 scrollIntoView 连带滚动外层宿主容器
      const top = selected.offsetTop;
      const bottom = top + selected.offsetHeight;
      if (top < this.list.scrollTop) {
        this.list.scrollTop = top;
      } else if (bottom > this.list.scrollTop + this.list.clientHeight) {
        this.list.scrollTop = bottom - this.list.clientHeight;
      }
    }
  }

  private pick(hit: TItem): void {
    this.close();
    this.onPick(hit);
  }

  private close(): void {
    this.popup.hidden = true;
    this.input.setAttribute('aria-expanded', 'false');
    this.input.removeAttribute('aria-activedescendant');
  }
}

/**
 * 功能路线思维导图节点查找器（薄封装 NodeFinder）：
 * 保持对 atlas-controller.ts 的构造签名与 setSource(project, flows) 接口零回归兼容。
 */
export class BusinessNodeFinder {
  private readonly finder: NodeFinder<FinderItem<string[]>>;
  private project = '';
  private flows: BusinessFlow[] = [];

  constructor(onPick: (hit: NodeHit) => void) {
    this.finder = new NodeFinder<FinderItem<string[]>>({
      idPrefix: 'biz-node',
      emptyText: '没有找到匹配的节点',
      unitLabel: '个节点',
      openOnEmpty: false,
      onPick: (item) =>
        onPick({
          id: item.id,
          title: item.title,
          context: item.context,
          ancestors: item.meta ?? [],
        }),
    });
  }

  /** 跟随当前项目快照失效，下次输入才建索引；已打开的结果同步反映改名或删除。 */
  setSource(project: string, flows: BusinessFlow[]): void {
    if (this.project === project && this.flows === flows) return;
    this.project = project;
    this.flows = flows;
    this.finder.setLazySource(
      Boolean(project),
      () => indexBusinessFlowNodes(project, flows),
      { resetQuery: !project },
    );
  }
}
