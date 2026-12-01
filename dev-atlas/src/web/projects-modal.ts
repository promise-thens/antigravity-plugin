/**
 * 项目管理、扫描任务与组合工作区弹窗控制器（projects-modal.ts）
 * 职责：
 * 1. 管理「项目与代码索引管理」弹窗（项目列表、刷新、失效目录清理、两档删除）；
 * 2. 管理后台扫描任务触发、顶部扫描进度横幅、扫描日志面板与轮询状态同步；
 * 3. 管理「组合多文件夹」工作区创建/编辑弹窗、原生目录选择器与常用目录快捷勾选。
 */

import type {
  DeleteProjectMode,
  DevAtlasTab,
  PickFoldersResult,
  ProjectInfo,
  ScanJob,
  WorkspaceGroup,
} from '../shared/protocol.js';
import { el } from './atlas-context-menu.js';
import type { AppBridge } from './bridge.js';

/** 格式化索引文件体积 */
function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 映射项目索引新鲜度展示文案与语义类名 */
function freshnessLabel(project: ProjectInfo): { text: string; cls: string } {
  switch (project.freshness) {
    case 'fresh':
      return { text: '索引最新', cls: 'is-fresh' };
    case 'stale':
      return { text: '代码有变更', cls: 'is-stale' };
    case 'missing_dir':
      return { text: '路径失效', cls: 'is-missing' };
    default:
      return { text: '未扫描', cls: '' };
  }
}

/** 项目管理弹窗控制器向协调门面交互的窄接口 */
export interface ProjectsModalHost {
  getActiveRepoPath: () => string;
  getWorkspaceGroups: () => WorkspaceGroup[];
  setWorkspaceGroups: (groups: WorkspaceGroup[]) => void;
  getRecentRoots: () => string[];
  getActiveWorkspaces: () => string[];
  onProjectsUpdated: (projects: ProjectInfo[]) => void;
  onGroupsUpdated: (groups: WorkspaceGroup[], switchToRoot?: string) => void;
  onSwitchRoot: (repoPath: string) => Promise<void>;
  onSwitchTab: (tab: DevAtlasTab) => Promise<void>;
  onActiveProjectScanCompleted: () => Promise<void>;
  onActiveProjectDeleted: (mode: DeleteProjectMode) => void;
  showToast: (message: string, kind?: 'info' | 'success' | 'error') => void;
}

/**
 * 项目与索引管理弹窗控制器：
 * 维护项目缓存、后台扫描轮询、扫描进度横幅、以及多文件夹组合工作区编辑弹窗。
 */
export class ProjectsModalController {
  private readonly bridge: AppBridge;
  private readonly host: ProjectsModalHost;

  private editingGroupId: string | null = null;
  private draftGroupFolders: Array<{ path: string; alias: string }> = [];
  private groupNameManuallyEdited = false;
  private projects: ProjectInfo[] = [];
  private projectsLoaded = false;
  private initialProjectsRequest?: Promise<ProjectInfo[]>;
  private pendingDeleteProject: ProjectInfo | null = null;
  private activeJob: ScanJob | null = null;
  private scanPollTimer: number | undefined;

  // 顶栏状态与扫描进度条 DOM
  private readonly btnIndexStatus = el<HTMLButtonElement>('btn-index-status');
  private readonly scanBanner = el<HTMLDivElement>('scan-banner');
  private readonly scanBannerTitle = el<HTMLElement>('scan-banner-title');
  private readonly scanBannerPhase = el<HTMLSpanElement>('scan-banner-phase');
  private readonly scanBannerBar = el<HTMLDivElement>('scan-banner-bar');
  private readonly scanBannerPct = el<HTMLSpanElement>('scan-banner-pct');
  private readonly btnCancelScan = el<HTMLButtonElement>('btn-cancel-scan');

  // 项目与索引管理弹窗 DOM
  private readonly modalProjects = el<HTMLDialogElement>('modal-projects');
  private readonly btnCloseProjects = el<HTMLButtonElement>('btn-close-projects');
  private readonly scanCustomForm = el<HTMLFormElement>('scan-custom-form');
  private readonly customRepoInput = el<HTMLInputElement>('custom-repo-input');
  private readonly btnRefreshProjects = el<HTMLButtonElement>('btn-refresh-projects');
  private readonly btnPruneMissing = el<HTMLButtonElement>('btn-prune-missing');
  private readonly scanLogPanel = el<HTMLDivElement>('scan-log-panel');
  private readonly scanLogTitle = el<HTMLSpanElement>('scan-log-title');
  private readonly scanLogStatus = el<HTMLSpanElement>('scan-log-status');
  private readonly scanLogPre = el<HTMLPreElement>('scan-log-pre');
  private readonly projectGrid = el<HTMLDivElement>('project-grid');

  // 组合多文件夹工作区弹窗 DOM
  private readonly btnNewWorkspaceGroup = el<HTMLButtonElement>('btn-new-workspace-group');
  private readonly modalWorkspaceGroup = el<HTMLDialogElement>('modal-workspace-group');
  private readonly workspaceGroupForm = el<HTMLFormElement>('workspace-group-form');
  private readonly modalGroupTitle = el<HTMLHeadingElement>('modal-group-title');
  private readonly btnGroupClose = el<HTMLButtonElement>('btn-group-close');
  private readonly groupNameInput = el<HTMLInputElement>('group-name-input');
  private readonly btnPickNativeFolders = el<HTMLButtonElement>('btn-pick-native-folders');
  private readonly groupFolderPathInput = el<HTMLInputElement>('group-folder-path-input');
  private readonly btnAddGroupFolder = el<HTMLButtonElement>('btn-add-group-folder');
  private readonly groupQuickPicksWrap = el<HTMLDivElement>('group-quick-picks-wrap');
  private readonly groupQuickPicks = el<HTMLDivElement>('group-quick-picks');
  private readonly groupSelectedFolders = el<HTMLDivElement>('group-selected-folders');
  private readonly chkGroupAutoScan = el<HTMLInputElement>('chk-group-auto-scan');
  private readonly btnDeleteGroup = el<HTMLButtonElement>('btn-delete-group');
  private readonly btnGroupCancel = el<HTMLButtonElement>('btn-group-cancel');

  // 两档删除弹窗 DOM
  private readonly modalAtlasDelete = el<HTMLDialogElement>('modal-atlas-delete');
  private readonly modalAtlasDeleteDesc = el<HTMLParagraphElement>('modal-atlas-delete-desc');
  private readonly btnAtlasDelCancel = el<HTMLButtonElement>('btn-atlas-del-cancel');
  private readonly btnAtlasDelIndexOnly = el<HTMLButtonElement>('btn-atlas-del-index-only');
  private readonly btnAtlasDelAll = el<HTMLButtonElement>('btn-atlas-del-all');

  constructor(bridge: AppBridge, host: ProjectsModalHost) {
    this.bridge = bridge;
    this.host = host;
    this.bindEvents();
  }

  /** 确保已拉取项目与索引列表（懒加载，不拖慢首屏文件编辑启动） */
  async ensureProjectsLoaded(): Promise<ProjectInfo[]> {
    if (this.projectsLoaded) return this.projects;
    // 启动预加载和首次打开面板可能重叠，等同一次在途请求即可。
    this.initialProjectsRequest ??= this.refreshProjects().finally(() => {
      this.initialProjectsRequest = undefined;
    });
    return this.initialProjectsRequest;
  }

  /** 返回当前内存缓存的项目列表 */
  getCachedProjects(): ProjectInfo[] {
    return this.projects;
  }

  /** 查找当前活跃工作区对应的项目信息 */
  currentProject(): ProjectInfo | undefined {
    const clean = this.host.getActiveRepoPath().replace(/\/+$/, '');
    return this.projects.find((p) => p.repoPath.replace(/\/+$/, '') === clean);
  }

  /** 刷新全部项目与索引状态 */
  async refreshProjects(): Promise<ProjectInfo[]> {
    const res = await this.bridge.callTool<{ projects: ProjectInfo[]; activeScanJobs: ScanJob[] }>(
      'app_list_projects',
    );
    this.projects = res.projects;
    this.projectsLoaded = true;
    const running = res.activeScanJobs.find((j) => j.status === 'running' || j.status === 'queued');
    if (running) {
      this.activeJob = running;
      this.renderScanProgress();
      this.ensureScanPolling();
    }
    this.updateIndexStatusPill();
    this.renderProjectsGrid();
    this.host.onProjectsUpdated(this.projects);
    return this.projects;
  }

  /** 打开「项目与索引管理」弹窗 */
  async openProjectsModal(): Promise<void> {
    const activeRepoPath = this.host.getActiveRepoPath();
    this.customRepoInput.value = activeRepoPath.startsWith('group:') ? '' : activeRepoPath || '';
    this.modalProjects.showModal();
    await this.refreshProjects();
  }

  /** 更新顶部栏右侧索引状态药丸 */
  updateIndexStatusPill(): void {
    if (this.activeJob && (this.activeJob.status === 'running' || this.activeJob.status === 'queued')) {
      this.btnIndexStatus.textContent = `扫描中 ${this.activeJob.percent}%`;
      this.btnIndexStatus.className = 'index-pill is-info';
      return;
    }
    const proj = this.currentProject();
    if (!proj) {
      this.btnIndexStatus.textContent = '索引管家';
      this.btnIndexStatus.className = 'index-pill';
      return;
    }
    if (!proj.indexed) {
      this.btnIndexStatus.textContent = proj.isGroup
        ? `未建索引 (0/${proj.memberCount ?? 0})`
        : '未建索引 · 点击扫描';
      this.btnIndexStatus.className = 'index-pill is-unindexed';
      return;
    }
    const badge = freshnessLabel(proj);
    this.btnIndexStatus.textContent = proj.isGroup
      ? `${badge.text} (${proj.indexedMemberCount ?? 0}/${proj.memberCount ?? 0})`
      : badge.text;
    this.btnIndexStatus.className = `index-pill ${badge.cls}`;
    this.btnIndexStatus.title = proj.freshnessHint || proj.repoPath;
  }

  /** 启动后台扫描任务并轮询进度 */
  async startScan(repoPath: string, force = false): Promise<void> {
    try {
      const res = await this.bridge.callTool<{ job: ScanJob }>('app_scan_project', {
        repoPath,
        force,
      });
      this.activeJob = res.job;
      this.renderScanProgress();
      this.updateIndexStatusPill();
      this.ensureScanPolling();
      this.host.showToast(`已启动后台扫描：${res.job.repoName}`, 'info');
    } catch (err) {
      this.host.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  /** 渲染顶部扫描进度条与弹窗内的实时扫描日志 */
  private renderScanProgress(): void {
    if (!this.activeJob) {
      this.scanBanner.hidden = true;
      return;
    }
    const isActive = this.activeJob.status === 'running' || this.activeJob.status === 'queued';
    this.scanBanner.hidden = !isActive;
    this.scanBannerTitle.textContent = `正在扫描 ${this.activeJob.repoName}`;
    this.scanBannerPhase.textContent = this.activeJob.phase;
    this.scanBannerBar.style.width = `${this.activeJob.percent}%`;
    this.scanBannerPct.textContent = `${this.activeJob.percent}%`;

    this.scanLogPanel.hidden = false;
    this.scanLogTitle.textContent = `扫描日志：${this.activeJob.repoName}`;
    this.scanLogStatus.textContent =
      this.activeJob.status === 'completed'
        ? '扫描完成'
        : this.activeJob.status === 'failed'
          ? '扫描失败'
          : this.activeJob.status === 'cancelled'
            ? '已取消'
            : `${this.activeJob.percent}% · ${this.activeJob.phase}`;
    this.scanLogStatus.className = `status-badge ${
      this.activeJob.status === 'completed'
        ? 'is-fresh'
        : this.activeJob.status === 'failed' || this.activeJob.status === 'cancelled'
          ? 'is-error'
          : 'is-info'
    }`;
    this.scanLogPre.textContent = this.activeJob.logs.join('\n');
    this.scanLogPre.scrollTop = this.scanLogPre.scrollHeight;
  }

  /** 开启扫描任务进度轮询 */
  private ensureScanPolling(): void {
    if (this.scanPollTimer !== undefined) return;
    this.scanPollTimer = window.setInterval(async () => {
      if (
        !this.activeJob ||
        (this.activeJob.status !== 'running' && this.activeJob.status !== 'queued')
      ) {
        window.clearInterval(this.scanPollTimer);
        this.scanPollTimer = undefined;
        return;
      }
      try {
        const res = await this.bridge.callTool<{ job: ScanJob }>('app_get_scan_job', {
          jobId: this.activeJob.id,
        });
        this.activeJob = res.job;
        this.renderScanProgress();
        this.updateIndexStatusPill();
        if (this.activeJob.status === 'completed') {
          window.clearInterval(this.scanPollTimer);
          this.scanPollTimer = undefined;
          this.host.showToast(`扫描完成：${this.activeJob.repoName}`, 'success');
          await this.refreshProjects();
          if (this.activeJob.repoPath === this.host.getActiveRepoPath()) {
            await this.host.onActiveProjectScanCompleted();
          }
        } else if (this.activeJob.status === 'failed' || this.activeJob.status === 'cancelled') {
          window.clearInterval(this.scanPollTimer);
          this.scanPollTimer = undefined;
          if (this.activeJob.status === 'failed') {
            this.host.showToast(this.activeJob.error || '扫描失败，请查看索引弹窗日志', 'error');
          }
        }
      } catch {
        window.clearInterval(this.scanPollTimer);
        this.scanPollTimer = undefined;
      }
    }, 900);
  }

  /** 打开「组合多文件夹」创建或编辑弹窗 */
  openWorkspaceGroupModal(group?: WorkspaceGroup): void {
    const activeRepoPath = this.host.getActiveRepoPath();
    this.editingGroupId = group?.id ?? null;
    this.modalGroupTitle.textContent = group ? `编辑组合项目：${group.name}` : '组合多文件夹（联合检索）';
    this.groupNameInput.value = group?.name ?? '';
    this.groupNameManuallyEdited = Boolean(group?.name);
    this.groupFolderPathInput.value = '';
    this.draftGroupFolders = group
      ? group.folders.map((f) => ({ path: f.path, alias: f.alias }))
      : [];
    this.btnDeleteGroup.hidden = !group;
    this.chkGroupAutoScan.checked = !group;

    // 新建时默认帮用户把当前打开的单仓放进草稿，减少重复点击
    if (!group && activeRepoPath && !activeRepoPath.startsWith('group:')) {
      this.addDraftGroupPaths([activeRepoPath]);
    } else {
      this.renderGroupModalQuickPicks();
      this.renderGroupModalFolders();
    }

    this.modalWorkspaceGroup.showModal();
    void this.ensureProjectsLoaded().then(() => {
      if (this.modalWorkspaceGroup.open) {
        this.renderGroupModalQuickPicks();
        this.renderGroupModalFolders();
      }
    });
  }

  /** 将新增文件夹路径追加到草稿列表并去重、自动生成别名与建议组合名称 */
  private addDraftGroupPaths(rawPaths: string[]): void {
    let added = 0;
    const cleanNorm = (p: string) => p.trim().replace(/[\\/]+$/, '');
    const existingSet = new Set(this.draftGroupFolders.map((f) => cleanNorm(f.path)));
    const usedAliases = new Set(this.draftGroupFolders.map((f) => f.alias));

    for (const raw of rawPaths) {
      const cleaned = cleanNorm(raw);
      if (!cleaned || existingSet.has(cleaned)) continue;
      existingSet.add(cleaned);
      const baseAlias = cleaned.split(/[\\/]/).pop() || 'folder';
      let alias = baseAlias;
      let idx = 2;
      while (usedAliases.has(alias)) {
        alias = `${baseAlias}-${idx}`;
        idx += 1;
      }
      usedAliases.add(alias);
      this.draftGroupFolders.push({ path: cleaned, alias });
      added += 1;
    }

    if (added > 0 && !this.groupNameManuallyEdited && !this.groupNameInput.value.trim()) {
      const previewAliases = this.draftGroupFolders.slice(0, 2).map((f) => f.alias);
      this.groupNameInput.value =
        this.draftGroupFolders.length > 2
          ? `${previewAliases.join(' + ')} 等 ${this.draftGroupFolders.length} 个目录`
          : previewAliases.join(' + ');
    }

    this.renderGroupModalQuickPicks();
    this.renderGroupModalFolders();
  }

  /** 渲染组合弹窗内「快速勾选已有 / 常用文件夹」芯片 */
  private renderGroupModalQuickPicks(): void {
    const cleanNorm = (p: string) => p.trim().replace(/[\\/]+$/, '');
    const candidateMap = new Map<string, { path: string; label: string; indexed: boolean }>();

    for (const p of this.projects) {
      if (p.isGroup || !p.existsOnDisk) continue;
      candidateMap.set(cleanNorm(p.repoPath), {
        path: p.repoPath,
        label: p.name,
        indexed: p.indexed,
      });
    }
    for (const wp of [...this.host.getActiveWorkspaces(), ...this.host.getRecentRoots()]) {
      if (!wp || wp.startsWith('group:')) continue;
      const key = cleanNorm(wp);
      if (!candidateMap.has(key)) {
        candidateMap.set(key, {
          path: wp,
          label: key.split(/[\\/]/).pop() || wp,
          indexed: false,
        });
      }
    }

    const candidates = Array.from(candidateMap.values());
    this.groupQuickPicksWrap.hidden = candidates.length === 0;
    this.groupQuickPicks.textContent = '';

    const selectedSet = new Set(this.draftGroupFolders.map((f) => cleanNorm(f.path)));
    for (const item of candidates) {
      const key = cleanNorm(item.path);
      const isPicked = selectedSet.has(key);
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `group-pick-chip${isPicked ? ' is-picked' : ''}`;
      chip.title = item.path;
      chip.textContent = `${isPicked ? '✓ ' : '+ '}${item.label}${item.indexed ? ' · 已索引' : ''}`;
      chip.addEventListener('click', () => {
        if (isPicked) {
          this.draftGroupFolders = this.draftGroupFolders.filter((f) => cleanNorm(f.path) !== key);
          this.renderGroupModalQuickPicks();
          this.renderGroupModalFolders();
        } else {
          this.addDraftGroupPaths([item.path]);
        }
      });
      this.groupQuickPicks.appendChild(chip);
    }
  }

  /** 渲染组合弹窗中已加入的成员文件夹与可编辑别名行 */
  private renderGroupModalFolders(): void {
    this.groupSelectedFolders.textContent = '';
    if (this.draftGroupFolders.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'meta-kv';
      empty.textContent = '尚未添加任何文件夹，请点击上方按钮选目录、快捷勾选或粘贴本地路径。';
      this.groupSelectedFolders.appendChild(empty);
      return;
    }

    const cleanNorm = (p: string) => p.trim().replace(/[\\/]+$/, '');
    const projByPath = new Map(
      this.projects.filter((p) => !p.isGroup).map((p) => [cleanNorm(p.repoPath), p]),
    );

    this.draftGroupFolders.forEach((folder, idx) => {
      const row = document.createElement('div');
      row.className = 'group-folder-row';

      const aliasInput = document.createElement('input');
      aliasInput.type = 'text';
      aliasInput.className = 'group-alias-input';
      aliasInput.value = folder.alias;
      aliasInput.placeholder = '别名';
      aliasInput.title = '在组合目录树中显示的顶层文件夹名称';
      aliasInput.addEventListener('input', () => {
        this.draftGroupFolders[idx].alias = aliasInput.value;
      });

      const pathSpan = document.createElement('span');
      pathSpan.className = 'group-folder-path';
      pathSpan.textContent = folder.path;
      pathSpan.title = folder.path;

      const proj = projByPath.get(cleanNorm(folder.path));
      const statusBadge = document.createElement('span');
      statusBadge.className = `status-badge ${proj?.indexed ? 'is-fresh' : ''}`;
      statusBadge.textContent = proj?.indexed ? '已索引' : '待扫描';

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'popover-remove-btn';
      removeBtn.title = '移除此文件夹';
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', () => {
        this.draftGroupFolders.splice(idx, 1);
        this.renderGroupModalQuickPicks();
        this.renderGroupModalFolders();
      });

      row.append(aliasInput, pathSpan, statusBadge, removeBtn);
      this.groupSelectedFolders.appendChild(row);
    });
  }

  /** 渲染项目管理弹窗中的项目卡片网格 */
  private renderProjectsGrid(): void {
    this.projectGrid.textContent = '';
    if (this.projects.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'card-box';
      empty.textContent =
        '暂无已扫描或活跃的项目，可在上方输入本地目录路径立即扫描，或点击「+ 组合多文件夹」。';
      this.projectGrid.appendChild(empty);
      return;
    }

    const activeRepoPath = this.host.getActiveRepoPath();
    const workspaceGroups = this.host.getWorkspaceGroups();

    for (const proj of this.projects) {
      const card = document.createElement('div');
      // 与 styles.css 中的 .project-card.is-active 保持一致，高亮当前正在查看的项目卡片
      card.className = `project-card${proj.repoPath === activeRepoPath ? ' is-active' : ''}`;

      const badge = freshnessLabel(proj);
      const head = document.createElement('div');
      head.className = 'project-card-head';

      const titleWrap = document.createElement('div');
      titleWrap.style.minWidth = '0';
      const nameEl = document.createElement('div');
      nameEl.className = 'project-name';
      nameEl.textContent = proj.isGroup
        ? `📦 ${proj.name}（组合 · ${proj.memberCount ?? 0} 目录）`
        : `${proj.name}${proj.isActiveWorkspace ? ' · 当前工作区' : ''}`;
      const pathEl = document.createElement('div');
      pathEl.className = 'project-path';
      pathEl.textContent = proj.isGroup ? `组合标识：${proj.repoPath}` : proj.repoPath;
      titleWrap.append(nameEl, pathEl);

      const badgeEl = document.createElement('span');
      badgeEl.className = `status-badge ${badge.cls}`;
      badgeEl.textContent = badge.text;
      if (proj.freshnessHint) badgeEl.title = proj.freshnessHint;

      head.append(titleWrap, badgeEl);
      card.appendChild(head);

      // 组合项目卡片内明确列出各成员目录路径
      if (proj.isGroup) {
        const grp = workspaceGroups.find((g) => `group:${g.id}` === proj.repoPath);
        if (grp && grp.folders.length > 0) {
          const membersBox = document.createElement('div');
          membersBox.className = 'project-card-members';
          for (const f of grp.folders) {
            const line = document.createElement('div');
            line.className = 'project-member-line';
            const aliasSpan = document.createElement('span');
            aliasSpan.className = 'project-member-alias';
            aliasSpan.textContent = `${f.alias}/`;
            const fPathSpan = document.createElement('span');
            fPathSpan.className = 'project-member-path';
            fPathSpan.textContent = f.path;
            fPathSpan.title = f.path;
            line.append(aliasSpan, fPathSpan);
            membersBox.appendChild(line);
          }
          card.appendChild(membersBox);
        }
      }

      const statsEl = document.createElement('div');
      statsEl.className = 'project-stats';
      const items = [
        `索引体积: ${proj.indexed ? formatBytes(proj.indexSizeBytes) : '无'}`,
        `功能路线: ${proj.businessFlowCount} 条`,
        `业务路线: ${proj.businessJourneyCount ?? 0} 条`,
      ];
      if (proj.isGroup) {
        items.push(`已索引成员: ${proj.indexedMemberCount ?? 0}/${proj.memberCount ?? 0}`);
      }
      if (proj.stats) {
        items.push(`文件: ${proj.stats.files}`);
        items.push(`执行流: ${proj.stats.processes}`);
      }
      statsEl.textContent = items.join(' · ');
      card.appendChild(statsEl);

      if (proj.freshnessHint) {
        const hintEl = document.createElement('div');
        hintEl.className = 'meta-kv';
        hintEl.textContent = proj.freshnessHint;
        card.appendChild(hintEl);
      }

      const actions = document.createElement('div');
      actions.className = 'project-actions';

      const btnOpen = document.createElement('button');
      btnOpen.type = 'button';
      btnOpen.className = 'btn btn-primary btn-sm';
      btnOpen.textContent =
        proj.repoPath === activeRepoPath
          ? '查看路线'
          : proj.isGroup
            ? '切换至此组合'
            : '切换至此项目';
      btnOpen.addEventListener('click', () => {
        this.modalProjects.close();
        if (proj.repoPath !== this.host.getActiveRepoPath()) {
          void this.host.onSwitchRoot(proj.repoPath).then(() => {
            void this.host.onSwitchTab('code');
          });
        } else {
          void this.host.onSwitchTab('code');
        }
      });
      actions.appendChild(btnOpen);

      if (proj.isGroup) {
        const grp = workspaceGroups.find((g) => `group:${g.id}` === proj.repoPath);
        if (grp) {
          const btnEdit = document.createElement('button');
          btnEdit.type = 'button';
          btnEdit.className = 'btn btn-secondary btn-sm';
          btnEdit.textContent = '编辑文件夹';
          btnEdit.addEventListener('click', () => {
            this.modalProjects.close();
            this.openWorkspaceGroupModal(grp);
          });
          actions.appendChild(btnEdit);
        }
      }

      if (proj.existsOnDisk) {
        const btnScan = document.createElement('button');
        btnScan.type = 'button';
        btnScan.className = 'btn btn-secondary btn-sm';
        btnScan.textContent = proj.isGroup
          ? proj.indexedMemberCount === proj.memberCount
            ? '增量检查'
            : '补扫成员索引'
          : proj.indexed
            ? '增量重扫'
            : '立即扫描';
        btnScan.addEventListener('click', () => {
          void this.startScan(proj.repoPath, false);
        });
        actions.appendChild(btnScan);

        if (proj.indexed) {
          const btnForce = document.createElement('button');
          btnForce.type = 'button';
          btnForce.className = 'btn btn-secondary btn-sm';
          btnForce.textContent = '全量重建';
          btnForce.addEventListener('click', () => {
            void this.startScan(proj.repoPath, true);
          });
          actions.appendChild(btnForce);
        }
      }

      if (proj.isGroup) {
        const btnDelGroup = document.createElement('button');
        btnDelGroup.type = 'button';
        btnDelGroup.className = 'btn btn-danger btn-sm';
        btnDelGroup.textContent = '解散组合';
        btnDelGroup.title = '移除组合配置，保留各成员文件夹自身的源码与代码索引';
        btnDelGroup.addEventListener('click', async () => {
          try {
            const res = await this.bridge.callTool<{
              workspaceGroups: WorkspaceGroup[];
              lastRoot: string;
            }>('app_delete_workspace_group', {
              groupId: proj.groupId || proj.repoPath,
              deleteFlows: false,
            });
            this.host.setWorkspaceGroups(res.workspaceGroups);
            const needSwitch =
              this.host.getActiveRepoPath() === proj.repoPath ? res.lastRoot || '' : undefined;
            this.host.onGroupsUpdated(res.workspaceGroups, needSwitch);
            await this.refreshProjects();
            this.host.showToast(`已解散组合「${proj.name}」（各成员索引已保留）`, 'info');
          } catch (err) {
            this.host.showToast(err instanceof Error ? err.message : String(err), 'error');
          }
        });
        actions.appendChild(btnDelGroup);
      } else if (proj.indexed || proj.businessFlowCount > 0 || (proj.businessJourneyCount ?? 0) > 0) {
        const btnDel = document.createElement('button');
        btnDel.type = 'button';
        btnDel.className = 'btn btn-danger btn-sm';
        btnDel.textContent = '删除/清理';
        btnDel.addEventListener('click', () => {
          this.pendingDeleteProject = proj;
          this.modalAtlasDeleteDesc.textContent = `项目：${proj.name}（${proj.repoPath}），索引占用 ${formatBytes(proj.indexSizeBytes)}，已沉淀 ${proj.businessFlowCount} 条功能路线、${proj.businessJourneyCount ?? 0} 条业务路线。`;
          this.btnAtlasDelIndexOnly.disabled = !proj.indexed;
          this.modalAtlasDelete.showModal();
        });
        actions.appendChild(btnDel);
      }

      card.appendChild(actions);
      this.projectGrid.appendChild(card);
    }
  }

  /** 绑定项目管理弹窗、扫描取消按钮与组合工作区表单事件 */
  private bindEvents(): void {
    this.btnIndexStatus.addEventListener('click', () => {
      void this.openProjectsModal();
    });
    this.btnCloseProjects.addEventListener('click', () => this.modalProjects.close());

    this.btnCancelScan.addEventListener('click', async () => {
      if (!this.activeJob) return;
      try {
        const res = await this.bridge.callTool<{ job: ScanJob }>('app_cancel_scan_job', {
          jobId: this.activeJob.id,
        });
        this.activeJob = res.job;
        this.renderScanProgress();
        this.updateIndexStatusPill();
        this.host.showToast('已取消扫描任务', 'info');
      } catch (err) {
        this.host.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });

    this.btnNewWorkspaceGroup.addEventListener('click', () => {
      this.modalProjects.close();
      this.openWorkspaceGroupModal();
    });

    this.btnGroupClose.addEventListener('click', () => this.modalWorkspaceGroup.close());
    this.btnGroupCancel.addEventListener('click', () => this.modalWorkspaceGroup.close());

    this.groupNameInput.addEventListener('input', () => {
      this.groupNameManuallyEdited = this.groupNameInput.value.trim().length > 0;
    });

    this.btnPickNativeFolders.addEventListener('click', async () => {
      this.btnPickNativeFolders.disabled = true;
      try {
        const res = await this.bridge.callTool<PickFoldersResult>('app_pick_folders');
        if (!res.supported && res.message) {
          this.host.showToast(res.message, 'info');
          return;
        }
        if (res.paths && res.paths.length > 0) {
          this.addDraftGroupPaths(res.paths);
        }
      } catch (err) {
        this.host.showToast(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        this.btnPickNativeFolders.disabled = false;
      }
    });

    const addTypedFolder = () => {
      const val = this.groupFolderPathInput.value.trim();
      if (!val) return;
      this.addDraftGroupPaths([val]);
      this.groupFolderPathInput.value = '';
    };
    this.btnAddGroupFolder.addEventListener('click', addTypedFolder);
    this.groupFolderPathInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        addTypedFolder();
      }
    });

    this.btnDeleteGroup.addEventListener('click', async () => {
      if (!this.editingGroupId) return;
      const targetId = this.editingGroupId;
      try {
        const res = await this.bridge.callTool<{
          workspaceGroups: WorkspaceGroup[];
          lastRoot: string;
        }>('app_delete_workspace_group', { groupId: targetId, deleteFlows: false });
        this.modalWorkspaceGroup.close();
        this.host.setWorkspaceGroups(res.workspaceGroups);
        const switchTo =
          this.host.getActiveRepoPath() === `group:${targetId}` ? res.lastRoot || '' : undefined;
        this.host.onGroupsUpdated(res.workspaceGroups, switchTo);
        await this.refreshProjects();
        this.host.showToast('已解散该组合项目（各成员代码索引保留）', 'info');
      } catch (err) {
        this.host.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });

    this.workspaceGroupForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const name = this.groupNameInput.value.trim();
      if (!name) {
        this.host.showToast('请填写组合项目名称', 'error');
        return;
      }
      if (this.draftGroupFolders.length === 0) {
        this.host.showToast('请至少添加一个文件夹', 'error');
        return;
      }
      try {
        const res = await this.bridge.callTool<{
          group: WorkspaceGroup;
          workspaceGroups: WorkspaceGroup[];
        }>('app_save_workspace_group', {
          ...(this.editingGroupId ? { id: this.editingGroupId } : {}),
          name,
          folders: this.draftGroupFolders,
        });
        this.modalWorkspaceGroup.close();
        this.host.setWorkspaceGroups(res.workspaceGroups);
        const groupRef = `group:${res.group.id}`;
        this.host.onGroupsUpdated(res.workspaceGroups, groupRef);
        await this.refreshProjects();
        this.host.showToast(`已保存组合项目「${res.group.name}」`, 'success');

        if (this.chkGroupAutoScan.checked) {
          const groupProj = this.projects.find((p) => p.repoPath === groupRef);
          if (!groupProj || (groupProj.indexedMemberCount ?? 0) < (groupProj.memberCount ?? 0)) {
            void this.startScan(groupRef, false);
          }
        }
      } catch (err) {
        this.host.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });

    this.scanCustomForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const target = this.customRepoInput.value.trim();
      if (!target) return;
      void this.startScan(target, false);
    });

    this.btnRefreshProjects.addEventListener('click', () => {
      void this.refreshProjects();
    });

    this.btnPruneMissing.addEventListener('click', async () => {
      try {
        const res = await this.bridge.callTool<{ removedPaths: string[]; projects: ProjectInfo[] }>(
          'app_prune_missing_projects',
        );
        this.projects = res.projects;
        this.renderProjectsGrid();
        this.host.onProjectsUpdated(this.projects);
        this.host.showToast(
          res.removedPaths.length > 0
            ? `已清理 ${res.removedPaths.length} 个失效项目记录`
            : '没有发现路径失效的僵尸项目',
          'info',
        );
      } catch (err) {
        this.host.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });

    this.btnAtlasDelCancel.addEventListener('click', () => {
      this.pendingDeleteProject = null;
      this.modalAtlasDelete.close();
    });

    const confirmDelete = async (mode: DeleteProjectMode) => {
      if (!this.pendingDeleteProject) return;
      const target = this.pendingDeleteProject;
      this.pendingDeleteProject = null;
      this.modalAtlasDelete.close();
      try {
        const res = await this.bridge.callTool<{ projects: ProjectInfo[] }>('app_delete_project', {
          repoPath: target.repoPath,
          mode,
        });
        this.projects = res.projects;
        if (this.host.getActiveRepoPath().replace(/\/+$/, '') === target.repoPath.replace(/\/+$/, '')) {
          this.host.onActiveProjectDeleted(mode);
        }
        this.updateIndexStatusPill();
        this.renderProjectsGrid();
        this.host.onProjectsUpdated(this.projects);
        this.host.showToast(
          mode === 'index_only'
            ? `已清理 ${target.name} 的代码索引（功能与业务路线已保留）`
            : `已彻底删除 ${target.name} 的索引与功能/业务路线`,
          'success',
        );
      } catch (err) {
        this.host.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    };

    this.btnAtlasDelIndexOnly.addEventListener('click', () => void confirmDelete('index_only'));
    this.btnAtlasDelAll.addEventListener('click', () => void confirmDelete('all'));
  }

  /** 清理扫描进度轮询定时器 */
  dispose(): void {
    window.clearInterval(this.scanPollTimer);
    this.scanPollTimer = undefined;
  }
}
