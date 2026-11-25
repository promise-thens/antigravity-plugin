import type { AppBridge } from './bridge.js';

/** 引用保留选中时的快照，切文件后也能复核原文。 */
export interface Reference {
  label: string;
  text: string;
  context: string;
}

/** 同一面板内管理待附加与已附加的引用，串行更新宿主的下一条消息上下文。 */
export class ReferenceList {
  private items: Reference[] = [];
  private published = new Set<Reference>();
  private pending = Promise.resolve();
  private pill = document.getElementById('attached-context-pill')!;
  private button = document.getElementById('btn-context-list')!;
  private dialog = document.getElementById('context-dialog') as HTMLDialogElement;

  constructor(private bridge: AppBridge, private report: (message: string) => void) {
    this.button.onclick = () => this.dialog.showModal();
    document.getElementById('btn-clear-context')!.onclick = () => this.clear();
    document.getElementById('context-apply')!.onclick = () => this.submit();
  }

  add(item: Reference, immediately: boolean): void {
    if (!this.items.some(entry => entry.context === item.context)) this.items.push(item);
    this.render();
    if (immediately) this.submit();
  }

  clear(): void {
    if (!this.items.length && !this.published.size) return;
    this.items = [];
    this.update(() => []);
    this.render();
  }

  private submit(): void {
    const selection = [...this.items];
    this.update(() => selection);
    this.dialog.close();
  }

  private update(next: () => Reference[] | undefined): void {
    this.pending = this.pending.then(async () => {
      const snapshot = next();
      if (!snapshot) return;
      if (snapshot.length) {
        await this.bridge.attachModelContext(snapshot.map(item => item.context).join('\n\n'));
      } else {
        await this.bridge.clearModelContext();
      }
      this.published = new Set(snapshot);
      this.render();
    }).catch(err => this.report(err instanceof Error ? err.message : String(err)));
  }

  private remove(item: Reference): void {
    this.items = this.items.filter(entry => entry !== item);
    // 等待在途发布，以免刚删除的项又被旧的宿主响应标为已附加。
    this.update(() => this.published.has(item)
      ? [...this.published].filter(entry => entry !== item)
      : undefined);
    this.render();
  }

  private render(): void {
    this.pill.hidden = !this.items.length && !this.published.size;
    const applied = this.items.length === this.published.size && this.items.every(item => this.published.has(item));
    this.button.textContent = (applied ? '已附 ' : '已选 ') + this.items.length + ' 项';
    const list = document.getElementById('context-items')!;
    list.replaceChildren();
    for (const item of this.items) {
      const entry = document.createElement('article');
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'seg-btn';
      remove.textContent = '移除';
      remove.setAttribute('aria-label', '移除 ' + item.label);
      remove.onclick = () => this.remove(item);
      const label = document.createElement('strong');
      label.textContent = item.label;
      const snippet = document.createElement('pre');
      snippet.textContent = item.text;
      entry.append(remove, label, snippet);
      list.append(entry);
    }
    if (!this.items.length && !this.published.size && this.dialog.open) this.dialog.close();
  }
}
