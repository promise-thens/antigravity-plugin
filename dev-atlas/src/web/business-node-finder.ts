import type { BusinessFlow } from '../shared/protocol.js';

interface NodeHit {
  id: string;
  title: string;
  context: string;
  ancestors: string[];
}

const PAGE_SIZE = 10;

/** 从业务数据提取名称和所属路径，折叠的步骤也参与查询，无需生成 SVG 节点。 */
function indexNodes(project: string, flows: BusinessFlow[]): NodeHit[] {
  const nodes: NodeHit[] = [{ id: 'root', title: project, context: '项目', ancestors: [] }];
  const domains = new Set<string>();
  for (const flow of flows) {
    const path = flow.domainPath?.length ? flow.domainPath : ['未分组业务'];
    const ancestors: string[] = [];
    for (const [i, title] of path.entries()) {
      const id = 'domain:' + path.slice(0, i + 1).join('/');
      if (!domains.has(id)) {
        const parent = path.slice(0, i).join(' › ') || project;
        nodes.push({ id, title, context: '模块 · ' + parent, ancestors: [...ancestors] });
        domains.add(id);
      }
      ancestors.push(id);
    }
    const id = 'flow:' + flow.id;
    const parent = path.join(' › ');
    const isOutline = flow.detailLevel === 'outline' || (!flow.detailLevel && flow.steps.length === 0);
    nodes.push({ id, title: flow.title, context: `${isOutline ? '待深挖' : '业务'} · ${parent}`, ancestors });
    const stepAncestors = [...ancestors, id];
    flow.steps.forEach((step, i) => {
      nodes.push({
        id: 'step:' + flow.id + ':' + step.id,
        title: step.title,
        context: `步骤 ${i + 1} · ${parent} › ${flow.title}`,
        ancestors: stepAncestors,
      });
    });
  }
  return nodes;
}

/** 画布上的本地节点查询；每页只创建少量候选，方向键可连续跨页选择。 */
export class BusinessNodeFinder {
  private readonly input = document.querySelector<HTMLInputElement>('#biz-node-query')!;
  private readonly host = document.getElementById('biz-node-finder')!;
  private readonly popup = document.getElementById('biz-node-popup')!;
  private readonly list = document.getElementById('biz-node-options')!;
  private readonly count = document.getElementById('biz-node-count')!;
  private readonly prev = document.querySelector<HTMLButtonElement>('#biz-node-prev')!;
  private readonly next = document.querySelector<HTMLButtonElement>('#biz-node-next')!;
  private project = '';
  private flows: BusinessFlow[] = [];
  private index?: NodeHit[];
  private hits: NodeHit[] = [];
  private active = 0;

  constructor(private readonly onPick: (hit: NodeHit) => void) {
    this.input.addEventListener('input', () => this.search());
    const reopen = () => { if (this.popup.hidden) this.search(); };
    this.input.addEventListener('focus', reopen);
    this.input.addEventListener('click', reopen);
    this.input.addEventListener('blur', () => this.close());
    // 鼠标点结果或翻页时将键盘焦点留在输入框，可接着修改关键字。
    this.popup.addEventListener('mousedown', (e) => e.preventDefault());
    this.prev.addEventListener('click', () => this.showPage((this.page - 1) * PAGE_SIZE));
    this.next.addEventListener('click', () => this.showPage((this.page + 1) * PAGE_SIZE));
    this.input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && !this.popup.hidden) {
        e.preventDefault();
        this.close();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!this.input.value.trim()) return;
        e.preventDefault();
        if (this.popup.hidden) this.search();
        else if (this.hits.length) this.showPage(this.active + (e.key === 'ArrowDown' ? 1 : -1));
      } else if (e.key === 'Enter' && !this.popup.hidden && this.hits.length) {
        e.preventDefault();
        this.pick(this.hits[this.active]);
      }
    });
  }

  /** 跟随当前项目快照失效，下次输入才建索引；已打开的结果同步反映改名或删除。 */
  setSource(project: string, flows: BusinessFlow[]): void {
    if (this.project === project && this.flows === flows) return;
    this.project = project;
    this.flows = flows;
    this.index = undefined;
    this.hits = [];
    this.host.hidden = !project;
    if (!project) {
      this.input.value = '';
      this.close();
    } else if (!this.popup.hidden) {
      this.search();
    }
  }

  private search(): void {
    const query = this.input.value.trim().toLowerCase();
    if (!query || !this.project) return this.close();
    this.index ??= indexNodes(this.project, this.flows);
    this.hits = this.index.filter((node) => node.title.toLowerCase().includes(query));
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
    this.count.textContent = end ? `${start + 1}–${end} / ${this.hits.length} 个节点` : '没有找到匹配的节点';
    this.prev.hidden = this.next.hidden = this.hits.length <= PAGE_SIZE;
    this.prev.disabled = start === 0;
    this.next.disabled = end === this.hits.length;
    this.list.replaceChildren();
    this.input.removeAttribute('aria-activedescendant');
    for (let i = start; i < end; i++) {
      const hit = this.hits[i];
      const row = document.createElement('div');
      row.className = 'biz-node-option';
      row.id = 'biz-node-option-' + i;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(i === this.active));
      row.textContent = hit.title;
      const path = document.createElement('small');
      path.textContent = hit.context;
      row.append(path);
      row.addEventListener('click', () => this.pick(hit));
      this.list.append(row);
    }
    const selected = this.list.children[this.active - start] as HTMLElement | undefined;
    if (selected) {
      this.input.setAttribute('aria-activedescendant', selected.id);
      // 只滚动候选列表，避免浏览器顺带滚动外层的聊天窗口。
      const top = selected.offsetTop;
      const bottom = top + selected.offsetHeight;
      if (top < this.list.scrollTop) this.list.scrollTop = top;
      else if (bottom > this.list.scrollTop + this.list.clientHeight) this.list.scrollTop = bottom - this.list.clientHeight;
    }
  }

  private pick(hit: NodeHit): void {
    this.close();
    this.onPick(hit);
  }

  private close(): void {
    this.popup.hidden = true;
    this.input.setAttribute('aria-expanded', 'false');
    this.input.removeAttribute('aria-activedescendant');
  }
}
