import type {
  BusinessFlow,
  RouteSummary,
} from '../shared/protocol.js';
import { createFileIcon, createFolderIcon } from './icons.js';

/** 嵌套目录树中的节点模型（支持压缩连续单子目录链，贴合 IDE 文件树体验） */
interface TreeDirNode<T> {
  kind: 'dir';
  name: string;
  fullPath: string;
  children: Map<string, TreeDirNode<T> | TreeFileNode<T>>;
  totalCount: number;
}

interface TreeFileNode<T> {
  kind: 'file';
  name: string;
  fullPath: string;
  items: T[];
}

/** 极简业务大纲树分组节点 */
interface BizGroupNode {
  name: string;
  fullPath: string;
  domainPath: string[];
  children: Map<string, BizGroupNode>;
  flows: BusinessFlow[];
}

/** 根据路径片段向嵌套树插入一条归属到具体文件的记录 */
function insertTreeItem<T>(
  root: TreeDirNode<T>,
  rawFilePath: string | undefined,
  item: T,
): void {
  const clean = (rawFilePath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  const segments = clean ? clean.split('/').filter(Boolean) : ['其他模块', '(未定位文件)'];

  let dir = root;
  dir.totalCount += 1;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    const nextPath = dir.fullPath ? `${dir.fullPath}/${seg}` : seg;
    let child = dir.children.get(seg);
    if (!child || child.kind !== 'dir') {
      child = {
        kind: 'dir',
        name: seg,
        fullPath: nextPath,
        children: new Map(),
        totalCount: 0,
      };
      dir.children.set(seg, child);
    }
    dir = child;
    dir.totalCount += 1;
  }

  const fileName = segments[segments.length - 1];
  const filePath = dir.fullPath ? `${dir.fullPath}/${fileName}` : fileName;
  let fileNode = dir.children.get(`file:${fileName}`);
  if (!fileNode || fileNode.kind !== 'file') {
    fileNode = {
      kind: 'file',
      name: fileName,
      fullPath: filePath,
      items: [],
    };
    dir.children.set(`file:${fileName}`, fileNode);
  }
  fileNode.items.push(item);
}

/** 压缩只有一个子目录且没有同级文件的连续目录链（如 `src` -> `views` 合并成 `src/views`） */
function compactDirectoryNode<T>(node: TreeDirNode<T>): TreeDirNode<T> {
  for (const [k, child] of node.children.entries()) {
    if (child.kind === 'dir') {
      node.children.set(k, compactDirectoryNode(child));
    }
  }

  let current = node;
  while (current.fullPath && current.children.size === 1) {
    const onlyChild = Array.from(current.children.values())[0];
    if (onlyChild.kind !== 'dir') break;
    current = {
      kind: 'dir',
      name: `${current.name}/${onlyChild.name}`,
      fullPath: onlyChild.fullPath,
      children: onlyChild.children,
      totalCount: onlyChild.totalCount,
    };
  }
  return current;
}

/**
 * 真正的 IDE 嵌套目录文件树（同时支持代码路线目录树与极简业务大纲）：
 * 1. 自动按源码路径构建多层树并压缩单一子目录链；
 * 2. 为「业务路线」提供纯净大纲视图，去掉挤压文字的多余徽章，与中间思维导图双向高亮联动；
 * 3. 使用 `<details>`/`<summary>` 实现原生无障碍折叠，支持展开状态记忆与精确高亮。
 */
export class AtlasTreeView {
  private readonly host: HTMLElement;
  private readonly expandedDirs = new Set<string>();
  private initializedDefaultExpand = false;

  constructor(host: HTMLElement) {
    this.host = host;
  }

  /** 清空已记忆的展开状态（切换项目时调用） */
  resetExpanded(): void {
    this.expandedDirs.clear();
    this.initializedDefaultExpand = false;
  }

  /** 渲染接口路由（后端路由 + 前端 API + 跨端配对标识）目录树 */
  renderRoutes(
    routes: RouteSummary[],
    selectedRoute: () => string,
    expandAll: boolean,
    onSelect: (route: RouteSummary) => void,
  ): void {
    this.host.textContent = '';
    const root: TreeDirNode<RouteSummary> = {
      kind: 'dir',
      name: '',
      fullPath: '',
      children: new Map(),
      totalCount: 0,
    };

    for (const route of routes) {
      insertTreeItem(root, route.handler, route);
    }

    const compacted = compactDirectoryNode(root);
    this.renderTreeRoot(
      compacted,
      expandAll,
      (items) => items.some((r) => r.route === selectedRoute()),
      (route) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `atlas-tree-leaf${route.route === selectedRoute() ? ' is-selected' : ''}`;
        btn.dataset.route = route.route;
        btn.title = `${route.route}${route.fnName ? ` · ${route.fnName}()` : ''} (${route.handler})`;

        // 仅采纳合法 HTTP/协议动词作为左侧方法徽章，避免无方法前缀的 URL 路径被直接渲染成徽章文字
        const validMethodRe = /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|ALL|ANY|API|RPC|WS)$/i;
        const rawRoute = route.route.trim();
        const firstToken = rawRoute.split(/\s+/)[0] || '';
        const explicitMethod = route.method?.trim() || '';
        const methodName = (
          validMethodRe.test(explicitMethod)
            ? explicitMethod
            : validMethodRe.test(firstToken)
              ? firstToken
              : 'API'
        ).toUpperCase();
        const mLower = methodName.toLowerCase();
        const pill = document.createElement('span');
        pill.className = `http-pill ${['get', 'post', 'put', 'patch', 'delete'].includes(mLower) ? `m-${mLower}` : ''}`;
        pill.textContent = methodName;

        const urlText = rawRoute.toUpperCase().startsWith(`${methodName} `)
          ? rawRoute.slice(methodName.length + 1).trim()
          : rawRoute;

        const titleSpan = document.createElement('span');
        titleSpan.className = 'atlas-leaf-title';
        titleSpan.textContent = urlText;

        btn.append(pill, titleSpan);

        const isPaired =
          Boolean(route.pairedBackendRoute) ||
          Boolean(route.pairedFrontendApis && route.pairedFrontendApis.length > 0);
        if (isPaired) {
          const pairedPill = document.createElement('span');
          pairedPill.className = 'paired-pill';
          pairedPill.title = route.pairedBackendRoute
            ? `已配对后端：${route.pairedBackendRoute}`
            : `已配对前端：${route.pairedFrontendApis?.[0]?.route || ''}`;
          pairedPill.textContent = '全栈';
          btn.appendChild(pairedPill);
        }

        if (route.fnName) {
          const fnSpan = document.createElement('span');
          fnSpan.className = 'atlas-leaf-fn';
          fnSpan.textContent = route.fnName;
          btn.appendChild(fnSpan);
        }

        btn.addEventListener('click', () => onSelect(route));
        return btn;
      },
    );
  }

  /**
   * 渲染极简纯粹的业务目录大纲，与右侧横向思维导图双向高亮联动：
   * 仅保留项目根、模块文件夹与干净完整的业务标题，移除挤占空间的标签徽章。
   */
  renderBusinessOutline(
    repoName: string,
    flows: BusinessFlow[],
    selectedNodeId: string,
    expandAll: boolean,
    callbacks: {
      onSelectRoot: () => void;
      onSelectDomain: (domainPath: string[]) => void;
      onSelectFlow: (flow: BusinessFlow) => void;
    },
  ): void {
    this.host.textContent = '';

    // 顶部极简项目根入口
    const rootBtn = document.createElement('button');
    rootBtn.type = 'button';
    rootBtn.className = `atlas-outline-root${selectedNodeId === 'root' ? ' is-selected' : ''}`;
    rootBtn.dataset.nodeId = 'root';
    rootBtn.title = '查看项目整体业务定位';
    const rootDot = document.createElement('span');
    rootDot.className = 'outline-root-dot';
    const rootLabel = document.createElement('span');
    rootLabel.className = 'atlas-leaf-title';
    rootLabel.textContent = repoName || '当前项目';
    rootBtn.append(rootDot, rootLabel);
    rootBtn.addEventListener('click', () => callbacks.onSelectRoot());
    this.host.appendChild(rootBtn);

    const rootGroup: BizGroupNode = {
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
      let cursor = rootGroup;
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

    // 选中某一步骤时，左侧同步高亮所属业务功能
    const activeFlowId = selectedNodeId.startsWith('flow:')
      ? selectedNodeId.slice('flow:'.length)
      : selectedNodeId.startsWith('step:')
        ? selectedNodeId.split(':')[1] || ''
        : '';

    const containsSelection = (node: BizGroupNode): boolean => {
      if (selectedNodeId === `domain:${node.fullPath}`) return true;
      if (activeFlowId && node.flows.some((f) => f.id === activeFlowId)) return true;
      for (const child of node.children.values()) {
        if (containsSelection(child)) return true;
      }
      return false;
    };

    const countGroupStats = (node: BizGroupNode): { detailed: number; total: number } => {
      let detailed = 0;
      let total = 0;
      for (const f of node.flows) {
        total += 1;
        if (!(f.detailLevel === 'outline' || (!f.detailLevel && f.steps.length === 0))) {
          detailed += 1;
        }
      }
      for (const child of node.children.values()) {
        const sub = countGroupStats(child);
        detailed += sub.detailed;
        total += sub.total;
      }
      return { detailed, total };
    };

    const renderGroup = (group: BizGroupNode, depth: number): HTMLElement => {
      const details = document.createElement('details');
      details.className = 'atlas-tree-node';
      const domainNodeId = `domain:${group.fullPath}`;
      const dirKey = `biz:${group.fullPath}`;
      const isSelectedDomain = selectedNodeId === domainNodeId;
      const shouldOpen =
        expandAll ||
        containsSelection(group) ||
        this.expandedDirs.has(dirKey) ||
        (!this.initializedDefaultExpand && depth <= 1);
      if (shouldOpen) {
        details.open = true;
        this.expandedDirs.add(dirKey);
      }

      const summary = document.createElement('summary');
      summary.className = `atlas-tree-summary${isSelectedDomain ? ' is-selected' : ''}`;
      summary.dataset.nodeId = domainNodeId;
      summary.style.paddingLeft = `${depth * 14 + 8}px`;

      const chevron = document.createElement('span');
      chevron.className = 'atlas-tree-chevron';
      chevron.setAttribute('aria-hidden', 'true');
      chevron.textContent = '▸';

      const icon = createFolderIcon(details.open);
      const nameEl = document.createElement('span');
      nameEl.className = 'atlas-tree-name';
      nameEl.textContent = group.name;
      nameEl.title = group.fullPath;

      // 点击模块文字直接定位导图对应分支（若未展开则顺势展开）
      nameEl.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (!details.open) {
          details.open = true;
          this.expandedDirs.add(dirKey);
        }
        callbacks.onSelectDomain(group.domainPath);
      });

      summary.append(chevron, icon, nameEl);

      // 在业务目录树模块行右侧展示已深挖比例
      const groupStats = countGroupStats(group);
      if (groupStats.total > 0) {
        const progEl = document.createElement('span');
        const complete = groupStats.detailed === groupStats.total;
        progEl.className = `biz-tree-progress${complete ? ' is-complete' : ' is-pending'}`;
        progEl.title = complete
          ? `本模块 ${groupStats.total} 项功能已全部深挖`
          : `已深挖 ${groupStats.detailed} / ${groupStats.total} 项，仍有 ${groupStats.total - groupStats.detailed} 项待深挖`;
        progEl.textContent = `${groupStats.detailed}/${groupStats.total}`;
        summary.appendChild(progEl);
      }

      const body = document.createElement('div');
      body.className = 'atlas-tree-children';

      const sortedChildren = Array.from(group.children.values()).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const child of sortedChildren) {
        body.appendChild(renderGroup(child, depth + 1));
      }

      if (group.flows.length > 0) {
        const leafBox = document.createElement('div');
        leafBox.className = 'atlas-tree-leaves';
        leafBox.style.paddingLeft = `${(depth + 1) * 14 + 10}px`;

        for (const flow of group.flows) {
          const btn = document.createElement('button');
          btn.type = 'button';
          const isLeafSelected = activeFlowId === flow.id;
          const isOutline =
            flow.detailLevel === 'outline' || (!flow.detailLevel && flow.steps.length === 0);
          btn.className = `atlas-tree-leaf${isLeafSelected ? ' is-selected' : ''}${flow.stale ? ' is-stale' : ''}${isOutline ? ' is-outline' : ''}`;
          btn.dataset.nodeId = `flow:${flow.id}`;
          btn.title =
            flow.stale && flow.staleReason
              ? `${flow.title}（${flow.staleReason}）`
              : `${flow.title} — ${flow.description}`;

          const titleSpan = document.createElement('span');
          titleSpan.className = 'atlas-leaf-title';
          titleSpan.textContent = flow.title;
          btn.appendChild(titleSpan);

          if (isOutline) {
            const outlineTag = document.createElement('span');
            outlineTag.className = 'biz-tree-outline-tag';
            outlineTag.textContent = '待深挖';
            btn.appendChild(outlineTag);
          }

          if (flow.stale) {
            const staleTag = document.createElement('span');
            staleTag.className = 'biz-tree-stale-tag';
            staleTag.textContent = '已变更';
            btn.appendChild(staleTag);
          }

          btn.addEventListener('click', () => callbacks.onSelectFlow(flow));
          leafBox.appendChild(btn);
        }
        body.appendChild(leafBox);
      }

      details.addEventListener('toggle', () => {
        const folderSlot = summary.querySelector('.folder-icon');
        if (folderSlot) {
          folderSlot.replaceWith(createFolderIcon(details.open));
        }
        if (details.open) this.expandedDirs.add(dirKey);
        else this.expandedDirs.delete(dirKey);
      });

      details.append(summary, body);
      return details;
    };

    const topGroups = Array.from(rootGroup.children.values()).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    const frag = document.createDocumentFragment();
    for (const grp of topGroups) {
      frag.appendChild(renderGroup(grp, 0));
    }
    this.host.appendChild(frag);
    this.initializedDefaultExpand = true;

    // 联动滚动确保当前选中条目处于大纲可视范围
    const selectedEl = this.host.querySelector<HTMLElement>('.is-selected');
    selectedEl?.scrollIntoView({ block: 'nearest' });
  }

  private renderTreeRoot<T>(
    root: TreeDirNode<T>,
    expandAll: boolean,
    containsSelected: (items: T[]) => boolean,
    renderLeaf: (item: T) => HTMLElement,
  ): void {
    let defaultOpenBudget = 2;

    const dirHasSelected = (node: TreeDirNode<T> | TreeFileNode<T>): boolean => {
      if (node.kind === 'file') return containsSelected(node.items);
      for (const child of node.children.values()) {
        if (dirHasSelected(child)) return true;
      }
      return false;
    };

    const buildNode = (node: TreeDirNode<T> | TreeFileNode<T>, depth: number): HTMLElement => {
      if (node.kind === 'dir') {
        const details = document.createElement('details');
        details.className = 'atlas-tree-node';
        const isHit = dirHasSelected(node);
        const shouldOpen =
          expandAll ||
          isHit ||
          this.expandedDirs.has(node.fullPath) ||
          (!this.initializedDefaultExpand && depth === 0 && defaultOpenBudget-- > 0);

        const summary = document.createElement('summary');
        summary.className = 'atlas-tree-summary';
        summary.style.paddingLeft = `${depth * 14 + 6}px`;

        const chevron = document.createElement('span');
        chevron.className = 'atlas-tree-chevron';
        chevron.setAttribute('aria-hidden', 'true');
        chevron.textContent = '▸';

        const icon = createFolderIcon(shouldOpen);
        const nameEl = document.createElement('span');
        nameEl.className = 'atlas-tree-name';
        nameEl.textContent = node.name;
        nameEl.title = node.fullPath;

        const countEl = document.createElement('span');
        countEl.className = 'atlas-tree-count';
        countEl.textContent = String(node.totalCount);

        summary.append(chevron, icon, nameEl, countEl);

        const body = document.createElement('div');
        body.className = 'atlas-tree-children';

        // 按需懒渲染子目录和文件，避免几千条执行流一次性挂载海量 DOM 导致卡顿
        let populated = false;
        const populateChildren = () => {
          if (populated) return;
          populated = true;
          const sortedChildren = Array.from(node.children.values()).sort((a, b) => {
            if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
            return a.name.localeCompare(b.name);
          });
          const childFrag = document.createDocumentFragment();
          for (const child of sortedChildren) {
            childFrag.appendChild(buildNode(child, depth + 1));
          }
          body.appendChild(childFrag);
        };

        if (shouldOpen) {
          details.open = true;
          this.expandedDirs.add(node.fullPath);
          populateChildren();
        }

        details.addEventListener('toggle', () => {
          const folderSlot = summary.querySelector('.folder-icon');
          if (folderSlot) {
            folderSlot.replaceWith(createFolderIcon(details.open));
          }
          if (details.open) {
            populateChildren();
            this.expandedDirs.add(node.fullPath);
          } else {
            this.expandedDirs.delete(node.fullPath);
          }
        });

        details.append(summary, body);
        return details;
      }

      // 文件分组节点（同样按需延迟创建叶子按钮，降低初始 DOM 数量）
      const fileDetails = document.createElement('details');
      fileDetails.className = 'atlas-tree-node is-file-group';
      const isHit = containsSelected(node.items);
      const shouldOpen =
        expandAll ||
        isHit ||
        this.expandedDirs.has(`file:${node.fullPath}`) ||
        node.items.length <= 2;

      const summary = document.createElement('summary');
      summary.className = 'atlas-tree-summary';
      summary.style.paddingLeft = `${depth * 14 + 6}px`;

      const chevron = document.createElement('span');
      chevron.className = 'atlas-tree-chevron';
      chevron.setAttribute('aria-hidden', 'true');
      chevron.textContent = '▸';

      const icon = createFileIcon(node.name);
      const nameEl = document.createElement('span');
      nameEl.className = 'atlas-tree-name';
      nameEl.textContent = node.name;
      nameEl.title = node.fullPath;

      const countEl = document.createElement('span');
      countEl.className = 'atlas-tree-count';
      countEl.textContent = String(node.items.length);

      summary.append(chevron, icon, nameEl, countEl);

      const leafBox = document.createElement('div');
      leafBox.className = 'atlas-tree-leaves';
      leafBox.style.paddingLeft = `${(depth + 1) * 14 + 8}px`;

      let populated = false;
      const populateLeaves = () => {
        if (populated) return;
        populated = true;
        const leafFrag = document.createDocumentFragment();
        for (const item of node.items) {
          leafFrag.appendChild(renderLeaf(item));
        }
        leafBox.appendChild(leafFrag);
      };

      if (shouldOpen) {
        fileDetails.open = true;
        populateLeaves();
      }

      fileDetails.addEventListener('toggle', () => {
        if (fileDetails.open) {
          populateLeaves();
          this.expandedDirs.add(`file:${node.fullPath}`);
        } else {
          this.expandedDirs.delete(`file:${node.fullPath}`);
        }
      });

      fileDetails.append(summary, leafBox);
      return fileDetails;
    };

    const topChildren = Array.from(root.children.values()).sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    const frag = document.createDocumentFragment();
    for (const child of topChildren) {
      frag.appendChild(buildNode(child, 0));
    }
    this.host.appendChild(frag);
    this.initializedDefaultExpand = true;
  }
}
