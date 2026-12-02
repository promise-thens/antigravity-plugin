/**
 * Git 改动影响面雷达面板（git-impact-panel.ts）
 * 职责：
 * 1. 通过 CodeViewController 的扩展分段契约接入「代码路线」左栏第 4 分段（Git 改动）；
 * 2. 支持 working（工作区改动）/ last_commit（最近提交）/ base_branch（对比主干）三种模式与本地关键词过滤；
 * 3. 分三层展示「改动文件 & 受波及符号/路由」「受波及功能路线」「受波及业务主线节点」并支持一键跳转联动；
 * 4. 维护分段角标懒加载预热（严控并发槽位与竞态丢弃）及一键拼装结构化 Markdown 发给 AI 做 PR 自检。
 */

import type {
  BusinessJourneyCategory,
  GitAffectedFlowImpact,
  GitAffectedJourneyImpact,
  GitAffectedRouteImpact,
  GitAffectedSymbolImpact,
  GitChangedFileImpact,
  GitChangedRange,
  GitFileChangeStatus,
  GitImpactMode,
  GitImpactResult,
  WorkspaceGroup,
} from '../shared/protocol.js';
import { copyTextToClipboard } from './atlas-context-menu.js';
import type { AppBridge } from './bridge.js';
import type {
  CodeBrowseExtensionContext,
  CodeBrowseModeExtension,
} from './code-view-controller.js';

/** 雷达对比模式标签文案 */
const GIT_MODE_LABELS: Record<GitImpactMode, string> = {
  working: '工作区改动',
  last_commit: '最近提交',
  base_branch: '对比主干',
};

/** 文件变更状态短码、中文说明与样式类映射 */
const FILE_STATUS_META: Record<GitFileChangeStatus, { code: string; label: string; cls: string }> = {
  modified: { code: 'M', label: '修改', cls: 'st-modified' },
  added: { code: 'A', label: '新增', cls: 'st-added' },
  deleted: { code: 'D', label: '删除', cls: 'st-deleted' },
  untracked: { code: 'U', label: '未跟踪', cls: 'st-untracked' },
};

/** 业务主线分类中文标签 */
const JOURNEY_CATEGORY_LABELS: Record<BusinessJourneyCategory, string> = {
  main_flow: '主流程',
  entity_lifecycle: '生命周期',
  role_journey: '角色旅程',
};

/** 静默角标预热最小冷却间隔，避免短时间切 Tab 频繁重复请求 */
const WARMUP_MIN_INTERVAL_MS = 3500;

/** 拆解文件路径用于紧凑展示（若含组合项目成员别名，自动剥离前导 alias/ 避免重复） */
function splitFilePathForDisplay(
  filePath: string,
  memberAlias?: string,
): { fileName: string; dirPath: string } {
  let clean = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (memberAlias && clean.startsWith(`${memberAlias}/`)) {
    clean = clean.slice(memberAlias.length + 1);
  }
  const idx = clean.lastIndexOf('/');
  if (idx < 0) return { fileName: clean, dirPath: '' };
  return {
    fileName: clean.slice(idx + 1) || clean,
    dirPath: clean.slice(0, idx),
  };
}

/** 格式化单个改动行区间为 L12 或 L12-L38 文本 */
function formatRangeText(range: GitChangedRange): string {
  return range.startLine === range.endLine
    ? `L${range.startLine}`
    : `L${range.startLine}-L${range.endLine}`;
}

/** 解析路由字符串与显式方法字段，对齐代码目录树的 HTTP 胶囊配色规范 */
function parseRoutePillInfo(routeStr: string, explicitMethod?: string): {
  method: string;
  methodClass: string;
  url: string;
} {
  const validMethodRe = /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|ALL|ANY|API|RPC|WS)$/i;
  const raw = routeStr.trim();
  const firstToken = raw.split(/\s+/)[0] || '';
  const cleanExplicit = explicitMethod?.trim() || '';
  const method = (
    validMethodRe.test(cleanExplicit)
      ? cleanExplicit
      : validMethodRe.test(firstToken)
        ? firstToken
        : 'API'
  ).toUpperCase();
  const mLower = method.toLowerCase();
  const methodClass = ['get', 'post', 'put', 'patch', 'delete'].includes(mLower)
    ? `m-${mLower}`
    : '';
  const url = raw.toUpperCase().startsWith(`${method} `) ? raw.slice(method.length + 1).trim() : raw;
  return { method, methodClass, url };
}

/** 拼装用于 AI PR 自检与回归测试防漏测的结构化 Markdown 上下文 */
export function formatGitImpactMarkdown(
  result: GitImpactResult,
  opts: {
    projectName?: string;
    activeGroup?: WorkspaceGroup | null;
  } = {},
): string {
  const modeDesc =
    result.mode === 'base_branch'
      ? `对比主干分支 \`${result.baseRef || 'main/master'}...HEAD\``
      : result.mode === 'last_commit'
        ? '最近一次提交 `HEAD~1..HEAD`'
        : '工作区未提交改动（含暂存/未暂存/未跟踪）';

  const groupHint = opts.activeGroup
    ? `（组合项目「${opts.activeGroup.name}」：${opts.activeGroup.folders.map((f) => `${f.alias}=${f.path}`).join('，')}）`
    : '';
  const projectLine = opts.projectName
    ? `${opts.projectName}（\`${result.repoPath}\`${groupHint}）`
    : `\`${result.repoPath}\`${groupHint}`;

  const lines: string[] = [
    '# Git 改动影响面雷达（PR 自检上下文）',
    `- 项目：${projectLine}`,
    `- 对比范围：${modeDesc}`,
    `- 影响汇总：改动文件 ${result.summary.changedFiles} ｜ 受波及符号 ${result.summary.affectedSymbols} ｜ 受波及路由 ${result.summary.affectedRoutes} ｜ 受波及功能 ${result.summary.affectedFlows} ｜ 受波及业务主线 ${result.summary.affectedJourneys}`,
    '',
  ];

  // 1. 改动文件与精准行区间
  lines.push(`## 1. 改动文件与行区间（${result.changedFiles.length}）`);
  if (result.changedFiles.length === 0) {
    lines.push('- 无改动文件');
  } else {
    for (const file of result.changedFiles.slice(0, 35)) {
      const meta = FILE_STATUS_META[file.status];
      const rangeStr =
        file.ranges.length > 0
          ? file.ranges.slice(0, 5).map(formatRangeText).join(', ') +
            (file.ranges.length > 5 ? ` 等 ${file.ranges.length} 处` : '')
          : '全文件/无行号';
      const aliasTag = file.memberAlias ? ` [成员: ${file.memberAlias}]` : '';
      lines.push(`- [${meta.code} ${meta.label}] \`${file.filePath}\`${aliasTag}（${rangeStr}）`);
    }
    if (result.changedFiles.length > 35) {
      lines.push(`- … 其余 ${result.changedFiles.length - 35} 个文件已略`);
    }
  }
  lines.push('');

  // 2. 受波及符号与 1~2 跳上游调用链
  lines.push(`## 2. 受波及符号与 1~2 跳上游调用方（${result.affectedSymbols.length}）`);
  if (result.affectedSymbols.length === 0) {
    lines.push('- 暂无命中的图谱符号（或项目尚未建索引 / 改动文件无索引符号）');
  } else {
    for (const sym of result.affectedSymbols.slice(0, 25)) {
      const loc = `${sym.filePath}${sym.startLine ? `:${sym.startLine}` : ''}`;
      lines.push(`- \`${sym.name}\` (${sym.kind}, \`${loc}\`) — ${sym.reason}`);
      if (sym.callers.length > 0) {
        const callerText = sym.callers
          .slice(0, 8)
          .map(
            (c) =>
              `[${c.hop}跳] \`${c.name}\`${c.filePath ? ` (${c.filePath}${c.startLine ? `:${c.startLine}` : ''})` : ''}`,
          )
          .join('，');
        lines.push(`  - 上游调用链：${callerText}`);
      }
      if (sym.impactedRoutes?.length) {
        lines.push(`  - 关联路由：${sym.impactedRoutes.map((r) => `\`${r}\``).join('、')}`);
      }
    }
    if (result.affectedSymbols.length > 25) {
      lines.push(`- … 其余 ${result.affectedSymbols.length - 25} 个符号已略`);
    }
  }
  lines.push('');

  // 3. 受波及接口路由
  lines.push(`## 3. 受波及接口路由（${result.affectedRoutes.length}）`);
  if (result.affectedRoutes.length === 0) {
    lines.push('- 暂无受波及的前后端接口路由');
  } else {
    for (const route of result.affectedRoutes.slice(0, 25)) {
      const handlerLoc = `${route.handler}${route.line ? `:${route.line}` : ''}${route.fnName ? ` · ${route.fnName}` : ''}`;
      const pairHint = route.pairedBackendRoute
        ? ` [跨端配对后端: \`${route.pairedBackendRoute}\`]`
        : route.pairedFrontendApis?.length
          ? ` [跨端配对前端 ${route.pairedFrontendApis.length} 处]`
          : '';
      lines.push(
        `- \`${route.route}\`（\`${handlerLoc}\`）${pairHint} — ${route.reasons.join('；')}`,
      );
    }
  }
  lines.push('');

  // 4. 受波及功能路线卡片
  lines.push(`## 4. 受波及功能路线（${result.affectedFlows.length}）`);
  if (result.affectedFlows.length === 0) {
    lines.push('- 暂无已沉淀功能路线受影响');
  } else {
    for (const flow of result.affectedFlows.slice(0, 25)) {
      const domain = flow.domainPath.join(' / ') || '未分组业务';
      const lvl = flow.detailLevel === 'outline' ? '待深挖骨架' : '已深挖';
      const stepsStr = flow.matchedStepTitles?.length
        ? `；命中步骤：${flow.matchedStepTitles.join('、')}`
        : '';
      lines.push(
        `- [${domain}] **${flow.title}**（${lvl}${stepsStr}）— ${flow.reasons.join('；')}`,
      );
    }
  }
  lines.push('');

  // 5. 受波及业务主线节点
  lines.push(`## 5. 受波及业务主线节点（${result.affectedJourneys.length}）`);
  if (result.affectedJourneys.length === 0) {
    lines.push('- 暂无已沉淀端到端业务主线受影响');
  } else {
    for (const j of result.affectedJourneys.slice(0, 20)) {
      const cat = JOURNEY_CATEGORY_LABELS[j.category] || j.category;
      const ent = j.entityName ? ` · 实体:${j.entityName}` : '';
      const nodeStr = j.matchedNodes.map((n) => `\`${n.title}\``).join('、');
      lines.push(`- [${cat}${ent}] **${j.title}**｜命中环节：${nodeStr} — ${j.reasons.join('；')}`);
    }
  }

  if (result.warnings?.length) {
    lines.push('', '## 注意事项与降级提示');
    for (const w of result.warnings) {
      lines.push(`- ${w}`);
    }
  }

  lines.push(
    '',
    '## PR 自检与回归检查指令',
    '请结合以上代码改动行区间、上游调用链及关联业务链路，帮我完成 PR 上线前自检：',
    '1. 逐项检查改动文件与 1~2 跳调用方之间是否存在入参/出参契约不一致、空值边界、并发竞争或异常回滚遗漏；',
    '2. 核对受波及前后端接口路由的字段映射与错误提示是否保持同步；',
    '3. 针对受波及的「功能路线」与「业务主线节点」，给出最需要补充或重点复测的回归测试用例清单；',
    '4. 如功能或业务路线的源码实现口径已变更，请提醒需要同步更新对应路线卡片。',
  );

  return lines.join('\n');
}

/**
 * Git 改动影响面雷达前端控制器：
 * 实现 `CodeBrowseModeExtension` 接口以挂载到代码视图第 4 分段，同时维护角标计数与本地筛选体验。
 */
export class GitImpactPanel implements CodeBrowseModeExtension {
  readonly placeholder = '过滤改动文件、符号、Callers、接口、功能或业务主线…';

  private readonly bridge: AppBridge;
  private readonly badgeEl: HTMLSpanElement | null;
  private readonly getActiveRepoPath: () => string;
  private readonly isGitModeActive: () => boolean;
  private readonly canSendMessage: () => boolean;
  private readonly canUpdateModelContext: () => boolean;

  private mode: GitImpactMode = 'working';
  private baseBranchDraft = '';
  private currentRepoPath = '';
  private result: GitImpactResult | null = null;
  private loading = false;
  private errorMessage = '';
  private selectedItemKey = '';
  private requestSeq = 0;
  private inFlightKey: string | null = null;
  private inFlightPromise: Promise<GitImpactResult | null> | null = null;
  private lastWorkingFetchAt = 0;
  private lastWorkingRepoPath = '';
  private warmupTimer: number | undefined;
  private disposed = false;

  /** 记忆三层分组的折叠展开态，本地过滤或选中跳转时不意外收起 */
  private layerOpen = {
    code: true,
    flows: true,
    journeys: true,
  };

  // 最近一次上下文（用于面板内按钮直接触发回调与重绘）
  private lastCtx: CodeBrowseExtensionContext | null = null;

  // 持久化控制台 DOM，保证切换模式或输入分支名时不丢焦点
  private readonly rootEl: HTMLDivElement;
  private readonly controlsEl: HTMLDivElement;
  private readonly modeButtons = new Map<GitImpactMode, HTMLButtonElement>();
  private readonly refreshBtn: HTMLButtonElement;
  private readonly branchBarEl: HTMLDivElement;
  private readonly branchInputEl: HTMLInputElement;
  private readonly branchApplyBtn: HTMLButtonElement;
  private readonly baseRefChipEl: HTMLSpanElement;
  private readonly aiBarEl: HTMLDivElement;
  private readonly aiReviewBtn: HTMLButtonElement;
  private readonly aiSendNowBtn: HTMLButtonElement;
  private readonly aiCopyBtn: HTMLButtonElement;
  private readonly bodyEl: HTMLDivElement;

  constructor(options: {
    bridge: AppBridge;
    badgeEl: HTMLSpanElement | null;
    getActiveRepoPath: () => string;
    isGitModeActive: () => boolean;
  }) {
    this.bridge = options.bridge;
    this.badgeEl = options.badgeEl;
    this.getActiveRepoPath = options.getActiveRepoPath;
    this.isGitModeActive = options.isGitModeActive;
    this.canSendMessage = () => this.bridge.canSendMessage();
    this.canUpdateModelContext = () => this.bridge.canUpdateModelContext();

    this.rootEl = document.createElement('div');
    this.rootEl.className = 'git-impact-root';

    // ---- 1. 顶部控制条（对比模式切换 + 刷新 + 分支输入 + AI 自检主操作） ----
    this.controlsEl = document.createElement('div');
    this.controlsEl.className = 'git-radar-controls';

    const topRow = document.createElement('div');
    topRow.className = 'git-mode-row';

    const modeSeg = document.createElement('div');
    modeSeg.className = 'git-mode-seg';
    modeSeg.setAttribute('role', 'group');
    modeSeg.setAttribute('aria-label', 'Git 改动对比范围');

    const modes: Array<{ value: GitImpactMode; label: string; title: string }> = [
      { value: 'working', label: '工作区', title: '未提交的工作区改动（含暂存、未暂存与未跟踪）' },
      { value: 'last_commit', label: '最近提交', title: '对比最近一次提交（HEAD~1..HEAD）' },
      { value: 'base_branch', label: '对比主干', title: '对比基准主干分支（如 main/master...HEAD）' },
    ];
    for (const item of modes) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'git-mode-btn';
      btn.textContent = item.label;
      btn.title = item.title;
      btn.setAttribute('aria-pressed', String(item.value === this.mode));
      btn.addEventListener('click', () => {
        if (this.mode === item.value) return;
        this.mode = item.value;
        this.syncControlsUi();
        void this.loadImpact(true);
      });
      this.modeButtons.set(item.value, btn);
      modeSeg.appendChild(btn);
    }

    this.refreshBtn = document.createElement('button');
    this.refreshBtn.type = 'button';
    this.refreshBtn.className = 'git-refresh-btn';
    this.refreshBtn.title = '重新分析 Git 改动影响面';
    this.refreshBtn.setAttribute('aria-label', '刷新 Git 改动影响面');
    this.refreshBtn.appendChild(this.createRefreshSvg());
    this.refreshBtn.addEventListener('click', () => {
      void this.loadImpact(true);
    });

    topRow.append(modeSeg, this.refreshBtn);
    this.controlsEl.appendChild(topRow);

    // 基准分支输入条（仅 base_branch 模式显示）
    this.branchBarEl = document.createElement('div');
    this.branchBarEl.className = 'git-branch-bar';
    this.branchBarEl.hidden = true;

    this.branchInputEl = document.createElement('input');
    this.branchInputEl.type = 'text';
    this.branchInputEl.className = 'git-branch-input';
    this.branchInputEl.placeholder = '基准分支（留空自动探测 main/master）';
    this.branchInputEl.setAttribute('aria-label', '基准主干分支名称');
    this.branchInputEl.autocomplete = 'off';
    this.branchInputEl.addEventListener('input', () => {
      this.baseBranchDraft = this.branchInputEl.value;
    });
    this.branchInputEl.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        void this.loadImpact(true);
      }
    });

    this.branchApplyBtn = document.createElement('button');
    this.branchApplyBtn.type = 'button';
    this.branchApplyBtn.className = 'btn-xs git-branch-apply';
    this.branchApplyBtn.textContent = '对比';
    this.branchApplyBtn.addEventListener('click', () => {
      void this.loadImpact(true);
    });

    this.baseRefChipEl = document.createElement('span');
    this.baseRefChipEl.className = 'git-baseref-chip';
    this.baseRefChipEl.hidden = true;

    this.branchBarEl.append(this.branchInputEl, this.branchApplyBtn, this.baseRefChipEl);
    this.controlsEl.appendChild(this.branchBarEl);

    // 一键 AI PR 自检操作条
    this.aiBarEl = document.createElement('div');
    this.aiBarEl.className = 'git-ai-bar';
    this.aiBarEl.hidden = true;

    this.aiReviewBtn = document.createElement('button');
    this.aiReviewBtn.type = 'button';
    this.aiReviewBtn.className = 'git-ai-review-btn';
    this.aiReviewBtn.textContent = '✨ 附带影响面给 AI 做 PR 自检';
    this.aiReviewBtn.title = '拼装结构化 Markdown 影响面摘要并附带到当前对话';
    this.aiReviewBtn.addEventListener('click', () => void this.handleAttachForPrReview(false));

    this.aiSendNowBtn = document.createElement('button');
    this.aiSendNowBtn.type = 'button';
    this.aiSendNowBtn.className = 'git-ai-send-btn';
    this.aiSendNowBtn.textContent = '直接发送';
    this.aiSendNowBtn.title = '立即向当前对话发送影响面自检与回归检查提示';
    this.aiSendNowBtn.addEventListener('click', () => void this.handleAttachForPrReview(true));

    this.aiCopyBtn = document.createElement('button');
    this.aiCopyBtn.type = 'button';
    this.aiCopyBtn.className = 'git-ai-copy-btn';
    this.aiCopyBtn.textContent = '复制';
    this.aiCopyBtn.title = '复制结构化 Markdown 影响面摘要到剪贴板';
    this.aiCopyBtn.addEventListener('click', () => void this.handleCopyMarkdown());

    this.aiBarEl.append(this.aiReviewBtn, this.aiSendNowBtn, this.aiCopyBtn);
    this.controlsEl.appendChild(this.aiBarEl);

    // ---- 2. 主内容区（汇总条 + 告警条 + 三层雷达分组或空态） ----
    this.bodyEl = document.createElement('div');
    this.bodyEl.className = 'git-radar-body';

    this.rootEl.append(this.controlsEl, this.bodyEl);
    this.syncControlsUi();
  }

  /** 构建刷新矢量图标，避免依赖内联 HTML 字符串 */
  private createRefreshSvg(): SVGSVGElement {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'ui-icon');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('aria-hidden', 'true');

    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M13.5 8a5.5 5.5 0 1 1-1.4-3.7');
    const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    poly.setAttribute('points', '13.5 2.5 13.5 5.5 10.5 5.5');
    svg.append(path, poly);
    return svg;
  }

  /** 切到「Git 改动」分段或从其他视图激活时触发加载与刷新 */
  async onActivate(ctx: CodeBrowseExtensionContext): Promise<void> {
    this.lastCtx = ctx;
    this.ensureMounted(ctx.treeHost);
    if (!ctx.repoPath) {
      this.renderBody();
      return;
    }
    const repoChanged = this.currentRepoPath !== ctx.repoPath;
    if (repoChanged) {
      this.currentRepoPath = ctx.repoPath;
      this.result = null;
      this.errorMessage = '';
    }
    const needFetch =
      !this.result ||
      this.result.repoPath !== ctx.repoPath ||
      this.result.mode !== this.mode ||
      this.mode === 'working';
    if (needFetch) {
      await this.loadImpact(false);
    } else {
      this.renderBody();
    }
  }

  /** 渲染或根据搜索词局部过滤影响面面板 */
  renderList(ctx: CodeBrowseExtensionContext): void {
    this.lastCtx = ctx;
    this.ensureMounted(ctx.treeHost);
    if (ctx.repoPath && ctx.repoPath !== this.currentRepoPath) {
      this.currentRepoPath = ctx.repoPath;
      this.result = null;
      this.errorMessage = '';
    }
    this.syncControlsUi();
    this.renderBody();
  }

  /** 切换工作区根目录时彻底清理旧项目雷达缓存、角标计数与待执行定时器 */
  onReset(): void {
    this.requestSeq += 1;
    this.clearWarmupTimer();
    this.inFlightKey = null;
    this.inFlightPromise = null;
    this.currentRepoPath = '';
    this.result = null;
    this.loading = false;
    this.errorMessage = '';
    this.selectedItemKey = '';
    this.lastWorkingFetchAt = 0;
    this.lastWorkingRepoPath = '';
    this.updateBadge(null);
    this.syncControlsUi();
    if (this.lastCtx && this.isGitModeActive()) {
      this.renderBody();
    }
  }

  /** 项目扫描完成后（图谱索引更新），刷新当前结果以补全符号与路由影响 */
  async refreshAfterScan(): Promise<void> {
    const repoPath = this.getActiveRepoPath();
    if (!repoPath) return;
    if (this.isGitModeActive()) {
      await this.loadImpact(true);
    } else if (this.result || this.lastWorkingRepoPath === repoPath) {
      this.lastWorkingFetchAt = 0;
      this.scheduleBadgeWarmup(repoPath, 150);
    }
  }

  /**
   * 懒加载预热「Git 改动」分段计数角标：
   * 延后到主目录/路由加载完成后发起，防止抢占 `MAX_IN_FLIGHT = 3` 槽位。
   */
  scheduleBadgeWarmup(repoPath: string, delayMs = 140): void {
    if (this.disposed || !repoPath) return;
    if (this.isGitModeActive()) return;
    const now = Date.now();
    if (
      this.lastWorkingRepoPath === repoPath &&
      now - this.lastWorkingFetchAt < WARMUP_MIN_INTERVAL_MS
    ) {
      return;
    }
    this.clearWarmupTimer();
    this.warmupTimer = window.setTimeout(() => {
      this.warmupTimer = undefined;
      if (this.disposed || this.getActiveRepoPath() !== repoPath || this.isGitModeActive()) return;
      void this.fetchGitImpact({
        repoPath,
        mode: 'working',
        updatePanelState: true,
      });
    }, delayMs);
  }

  /** 销毁定时器和挂起状态 */
  dispose(): void {
    this.disposed = true;
    this.clearWarmupTimer();
  }

  /** 宿主交互能力就绪后同步更新 AI 自检主操作区按钮文案 */
  syncHostCapabilities(): void {
    this.syncControlsUi();
  }

  private clearWarmupTimer(): void {
    if (this.warmupTimer !== undefined) {
      window.clearTimeout(this.warmupTimer);
      this.warmupTimer = undefined;
    }
  }

  /** 确保持久化根节点已挂载进左侧容器，避免输入时丢失控件焦点 */
  private ensureMounted(treeHost: HTMLDivElement): void {
    if (treeHost.childElementCount !== 1 || treeHost.firstElementChild !== this.rootEl) {
      treeHost.replaceChildren(this.rootEl);
    }
  }

  /** 更新分段按钮上的实时改动文件计数角标 */
  private updateBadge(count: number | null): void {
    if (!this.badgeEl) return;
    if (count === null || count <= 0) {
      this.badgeEl.hidden = true;
      this.badgeEl.textContent = '0';
      this.badgeEl.removeAttribute('aria-label');
      return;
    }
    this.badgeEl.hidden = false;
    this.badgeEl.textContent = count > 99 ? '99+' : String(count);
    this.badgeEl.setAttribute('aria-label', `${count} 个未提交改动文件`);
    this.badgeEl.title = `当前工作区有 ${count} 个未提交改动文件`;
  }

  /** 同步顶部控制条的选中态、加载动画与按钮可用性 */
  private syncControlsUi(): void {
    for (const [m, btn] of this.modeButtons.entries()) {
      const pressed = m === this.mode;
      btn.setAttribute('aria-pressed', String(pressed));
      btn.classList.toggle('is-active', pressed);
    }

    this.branchBarEl.hidden = this.mode !== 'base_branch';
    if (this.branchInputEl.value !== this.baseBranchDraft) {
      this.branchInputEl.value = this.baseBranchDraft;
    }

    const activeBaseRef =
      this.mode === 'base_branch' && this.result?.mode === 'base_branch' ? this.result.baseRef : '';
    this.baseRefChipEl.hidden = !activeBaseRef;
    if (activeBaseRef) {
      this.baseRefChipEl.textContent = `基准: ${activeBaseRef}`;
      this.baseRefChipEl.title = `当前与 ${activeBaseRef}...HEAD 对比`;
    }

    this.refreshBtn.disabled = this.loading || !this.getActiveRepoPath();
    this.refreshBtn.classList.toggle('is-spinning', this.loading);
    this.branchApplyBtn.disabled = this.loading || !this.getActiveRepoPath();

    const res = this.result;
    const hasImpactData = Boolean(
      res &&
        res.isGitRepo &&
        (res.changedFiles.length > 0 ||
          res.affectedSymbols.length > 0 ||
          res.affectedRoutes.length > 0 ||
          res.affectedFlows.length > 0 ||
          res.affectedJourneys.length > 0),
    );
    this.aiBarEl.hidden = !hasImpactData;
    this.aiReviewBtn.disabled = !hasImpactData;

    const canAttach = this.canUpdateModelContext();
    const canSend = this.canSendMessage();
    this.aiReviewBtn.textContent = canAttach
      ? '✨ 附带影响面给 AI 做 PR 自检'
      : canSend
        ? '✨ 发送影响面给 AI 做 PR 自检'
        : '✨ 导出影响面给 AI 做 PR 自检';
    this.aiSendNowBtn.hidden = !canAttach || !canSend;
  }

  /** 发起 Git 影响面分析请求（带同参数在途去重和竞态丢弃） */
  private async loadImpact(force: boolean): Promise<void> {
    const repoPath = this.getActiveRepoPath();
    if (!repoPath) {
      this.loading = false;
      this.result = null;
      this.errorMessage = '';
      this.syncControlsUi();
      this.renderBody();
      return;
    }
    this.currentRepoPath = repoPath;
    this.clearWarmupTimer();
    await this.fetchGitImpact({
      repoPath,
      mode: this.mode,
      baseBranch: this.mode === 'base_branch' ? this.baseBranchDraft.trim() || undefined : undefined,
      updatePanelState: true,
      force,
    });
  }

  private async fetchGitImpact(params: {
    repoPath: string;
    mode: GitImpactMode;
    baseBranch?: string;
    updatePanelState: boolean;
    force?: boolean;
  }): Promise<GitImpactResult | null> {
    const { repoPath, mode, baseBranch, updatePanelState } = params;
    const key = `${repoPath}::${mode}::${baseBranch || ''}`;

    // 若相同参数的请求已在途且未强制刷新，直接复用该 Promise，避免浪费宿主并发槽位
    if (!params.force && this.inFlightKey === key && this.inFlightPromise) {
      const reused = await this.inFlightPromise;
      if (reused && updatePanelState && this.getActiveRepoPath() === repoPath) {
        this.applyLoadedResult(reused);
      }
      return reused;
    }

    const seq = ++this.requestSeq;
    const shouldRenderSpinner = updatePanelState && this.isGitModeActive();
    if (shouldRenderSpinner) {
      this.loading = true;
      this.errorMessage = '';
      this.syncControlsUi();
      // 若尚无旧结果时渲染加载卡片，否则保留旧结果只旋转刷新图标减少闪烁
      if (!this.result || this.result.repoPath !== repoPath) {
        this.renderBody();
      }
    }

    const promise = this.bridge
      .callTool<GitImpactResult>(
        'app_get_git_impact',
        {
          repoPath,
          mode,
          ...(baseBranch ? { baseBranch } : {}),
        },
        () => !this.disposed && this.getActiveRepoPath() === repoPath && seq === this.requestSeq,
      )
      .then((res) => {
        if (this.disposed || this.getActiveRepoPath() !== repoPath || seq !== this.requestSeq) {
          return null;
        }
        if (mode === 'working') {
          this.lastWorkingFetchAt = Date.now();
          this.lastWorkingRepoPath = repoPath;
          this.updateBadge(res.isGitRepo ? res.summary.changedFiles : 0);
        }
        if (updatePanelState && (this.mode === mode || !this.result)) {
          this.applyLoadedResult(res);
        }
        return res;
      })
      .catch((err) => {
        if (
          err instanceof DOMException &&
          err.name === 'AbortError'
        ) {
          return null;
        }
        if (this.disposed || this.getActiveRepoPath() !== repoPath || seq !== this.requestSeq) {
          return null;
        }
        if (updatePanelState && this.isGitModeActive()) {
          this.loading = false;
          this.errorMessage = err instanceof Error ? err.message : String(err);
          this.syncControlsUi();
          this.renderBody();
        }
        return null;
      })
      .finally(() => {
        if (this.inFlightPromise === promise) {
          this.inFlightKey = null;
          this.inFlightPromise = null;
        }
      });

    this.inFlightKey = key;
    this.inFlightPromise = promise;
    return promise;
  }

  private applyLoadedResult(res: GitImpactResult): void {
    this.loading = false;
    this.errorMessage = '';
    this.result = res;
    if (res.mode === 'working') {
      this.updateBadge(res.isGitRepo ? res.summary.changedFiles : 0);
    }
    this.syncControlsUi();
    if (this.isGitModeActive()) {
      this.renderBody();
    }
  }

  /** 根据搜索关键词本地过滤三层影响面结果 */
  private filterImpactResult(res: GitImpactResult, rawKw: string): {
    kw: string;
    changedFiles: GitChangedFileImpact[];
    affectedSymbols: GitAffectedSymbolImpact[];
    affectedRoutes: GitAffectedRouteImpact[];
    affectedFlows: GitAffectedFlowImpact[];
    affectedJourneys: GitAffectedJourneyImpact[];
  } {
    const kw = rawKw.trim().toLowerCase();
    if (!kw) {
      return {
        kw: '',
        changedFiles: res.changedFiles,
        affectedSymbols: res.affectedSymbols,
        affectedRoutes: res.affectedRoutes,
        affectedFlows: res.affectedFlows,
        affectedJourneys: res.affectedJourneys,
      };
    }

    const matchText = (...parts: Array<string | undefined>): boolean =>
      parts.some((p) => Boolean(p && p.toLowerCase().includes(kw)));

    const changedFiles = res.changedFiles.filter((f) => {
      const st = FILE_STATUS_META[f.status];
      return matchText(f.filePath, f.memberAlias, st.code, st.label);
    });

    const affectedSymbols = res.affectedSymbols.filter(
      (s) =>
        matchText(s.name, s.kind, s.filePath, s.reason) ||
        s.callers.some((c) => matchText(c.name, c.filePath)) ||
        (s.impactedRoutes || []).some((r) => matchText(r)),
    );

    const affectedRoutes = res.affectedRoutes.filter(
      (r) =>
        matchText(r.route, r.handler, r.fnName, r.method, r.framework, r.pairedBackendRoute) ||
        r.reasons.some((reason) => matchText(reason)) ||
        (r.matchedSymbols || []).some((m) => matchText(m)),
    );

    const affectedFlows = res.affectedFlows.filter(
      (f) =>
        matchText(f.title, f.domainPath.join('/')) ||
        (f.matchedStepTitles || []).some((t) => matchText(t)) ||
        f.matchedFiles.some((fp) => matchText(fp)) ||
        f.reasons.some((reason) => matchText(reason)),
    );

    const affectedJourneys = res.affectedJourneys.filter(
      (j) =>
        matchText(j.title, j.entityName, JOURNEY_CATEGORY_LABELS[j.category]) ||
        j.matchedNodes.some((n) => matchText(n.title)) ||
        j.reasons.some((reason) => matchText(reason)),
    );

    return {
      kw,
      changedFiles,
      affectedSymbols,
      affectedRoutes,
      affectedFlows,
      affectedJourneys,
    };
  }

  /** 渲染雷达主体区域（加载态 / 错误态 / 空状态 / 告警 / 三层折叠面板） */
  private renderBody(): void {
    const ctx = this.lastCtx;
    this.bodyEl.replaceChildren();

    if (!this.getActiveRepoPath()) {
      this.updateCatalogCount(ctx, '0 项', '');
      this.bodyEl.appendChild(
        this.createEmptyCard(
          '尚未选择项目工作区',
          '请从顶部工作区切换器打开一个本地代码目录或组合项目。',
        ),
      );
      return;
    }

    if (this.loading && (!this.result || this.result.repoPath !== this.getActiveRepoPath())) {
      this.updateCatalogCount(ctx, '分析中…', '');
      const card = document.createElement('div');
      card.className = 'git-empty-card is-loading';
      card.setAttribute('role', 'status');
      const spin = document.createElement('span');
      spin.className = 'canvas-spinner';
      spin.setAttribute('aria-hidden', 'true');
      const txt = document.createElement('span');
      txt.textContent = `正在分析${GIT_MODE_LABELS[this.mode]}影响面…`;
      card.append(spin, txt);
      this.bodyEl.appendChild(card);
      return;
    }

    if (this.errorMessage) {
      this.updateCatalogCount(ctx, '分析失败', this.errorMessage);
      this.bodyEl.appendChild(
        this.createEmptyCard('Git 影响面分析失败', this.errorMessage, [
          {
            label: '重新分析',
            primary: true,
            onClick: () => void this.loadImpact(true),
          },
        ]),
      );
      return;
    }

    const res = this.result;
    if (!res) {
      this.updateCatalogCount(ctx, '待分析', '');
      return;
    }

    // 非 Git 仓库优雅降级引导
    if (!res.isGitRepo) {
      this.updateCatalogCount(ctx, '非 Git 仓库', '当前目录未检测到 Git 版本库');
      const warnText =
        res.warnings?.join('；') || '当前目录（或组合项目成员）未初始化 Git 仓库，无法计算 Diff 影响面。';
      this.bodyEl.appendChild(
        this.createEmptyCard('未检测到 Git 仓库', warnText, [
          {
            label: '浏览项目文件',
            primary: true,
            onClick: () => ctx?.switchBrowseMode('files'),
          },
          {
            label: '查看接口路由',
            onClick: () => ctx?.switchBrowseMode('routes'),
          },
        ]),
      );
      return;
    }

    // 告警与大 Diff 截断提示条
    if ((res.warnings && res.warnings.length > 0) || res.truncated) {
      this.bodyEl.appendChild(this.buildWarningsBox(res.warnings || [], Boolean(res.truncated)));
    }

    // 干净工作区 / 当前对比范围内无改动
    const totalRawItems =
      res.changedFiles.length +
      res.affectedSymbols.length +
      res.affectedRoutes.length +
      res.affectedFlows.length +
      res.affectedJourneys.length;

    if (totalRawItems === 0) {
      this.updateCatalogCount(ctx, '0 改动', `${GIT_MODE_LABELS[res.mode]}下无文件变更`);
      const emptyActions =
        res.mode === 'working'
          ? [
              {
                label: '查看最近提交',
                primary: true,
                onClick: () => {
                  this.mode = 'last_commit';
                  this.syncControlsUi();
                  void this.loadImpact(true);
                },
              },
              {
                label: '对比主干分支',
                onClick: () => {
                  this.mode = 'base_branch';
                  this.syncControlsUi();
                  void this.loadImpact(true);
                },
              },
            ]
          : [
              {
                label: '回到工作区改动',
                primary: true,
                onClick: () => {
                  this.mode = 'working';
                  this.syncControlsUi();
                  void this.loadImpact(true);
                },
              },
            ];

      const emptyDesc =
        res.mode === 'working'
          ? '工作区干干净净，暂无未提交的代码变更。你可以切换查看「最近提交」或「对比主干」的变化影响面。'
          : res.mode === 'last_commit'
            ? '最近一次提交（HEAD~1..HEAD）没有检测到文件差异（或仓库仅有一个初始提交）。'
            : `相对于基准分支 ${res.baseRef || 'main/master'} 没有检测到新的代码差异。`;

      this.bodyEl.appendChild(
        this.createEmptyCard('当前对比范围内无代码改动', emptyDesc, emptyActions),
      );
      return;
    }

    const filtered = this.filterImpactResult(res, ctx?.keyword || '');
    const filteredCount =
      filtered.changedFiles.length +
      filtered.affectedSymbols.length +
      filtered.affectedRoutes.length +
      filtered.affectedFlows.length +
      filtered.affectedJourneys.length;

    const totalImpactObjects =
      res.summary.affectedSymbols +
      res.summary.affectedRoutes +
      res.summary.affectedFlows +
      res.summary.affectedJourneys;

    if (filtered.kw) {
      this.updateCatalogCount(
        ctx,
        `命中 ${filteredCount} / ${totalRawItems}`,
        `共 ${res.summary.changedFiles} 个改动文件，${totalImpactObjects} 处影响面`,
      );
    } else {
      this.updateCatalogCount(
        ctx,
        `${res.summary.changedFiles} 文件 · ${totalImpactObjects} 波及`,
        `${GIT_MODE_LABELS[res.mode]}${res.baseRef ? ` (${res.baseRef})` : ''}`,
      );
    }

    // 顶部 5 维影响面数字概览条
    this.bodyEl.appendChild(this.buildSummaryStrip(res));

    if (filteredCount === 0 && filtered.kw) {
      this.bodyEl.appendChild(
        this.createEmptyCard(
          '无匹配的影响面条目',
          `没有找到包含「${ctx?.keyword.trim()}」的改动文件、符号、接口或业务路线。`,
          [
            {
              label: '清空过滤词',
              primary: true,
              onClick: () => ctx?.clearKeyword(),
            },
          ],
        ),
      );
      return;
    }

    const layersWrap = document.createElement('div');
    layersWrap.className = 'git-layers';

    // 第一层：改动文件 & 受波及符号 / 路由
    layersWrap.appendChild(
      this.buildCodeLayer(
        filtered.changedFiles,
        filtered.affectedSymbols,
        filtered.affectedRoutes,
        Boolean(filtered.kw),
        res,
      ),
    );

    // 第二层：受波及功能路线
    layersWrap.appendChild(
      this.buildFlowsLayer(filtered.affectedFlows, Boolean(filtered.kw)),
    );

    // 第三层：受波及业务主线节点
    layersWrap.appendChild(
      this.buildJourneysLayer(filtered.affectedJourneys, Boolean(filtered.kw)),
    );

    this.bodyEl.appendChild(layersWrap);
  }

  private updateCatalogCount(
    ctx: CodeBrowseExtensionContext | null,
    text: string,
    title: string,
  ): void {
    if (!ctx) return;
    ctx.catalogCountEl.textContent = text;
    ctx.catalogCountEl.title = title;
  }

  /** 构建 5 维影响面紧凑概览条，点击可平滑滚动到对应分组 */
  private buildSummaryStrip(res: GitImpactResult): HTMLElement {
    const strip = document.createElement('div');
    strip.className = 'git-summary-strip';

    const items: Array<{ label: string; count: number; targetLayer: string; tone?: string }> = [
      { label: '文件', count: res.summary.changedFiles, targetLayer: 'code' },
      { label: '符号', count: res.summary.affectedSymbols, targetLayer: 'code', tone: 'accent' },
      { label: '路由', count: res.summary.affectedRoutes, targetLayer: 'code', tone: 'purple' },
      { label: '功能', count: res.summary.affectedFlows, targetLayer: 'flows', tone: 'teal' },
      { label: '主线', count: res.summary.affectedJourneys, targetLayer: 'journeys', tone: 'amber' },
    ];

    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `git-stat-cell${item.count > 0 ? ' is-nonzero' : ''}${item.tone ? ` tone-${item.tone}` : ''}`;
      btn.title = `定位到${item.label}影响层（${item.count} 项）`;

      const num = document.createElement('span');
      num.className = 'git-stat-num';
      num.textContent = String(item.count);

      const lbl = document.createElement('span');
      lbl.className = 'git-stat-label';
      lbl.textContent = item.label;

      btn.append(num, lbl);
      btn.addEventListener('click', () => {
        const group = this.bodyEl.querySelector<HTMLDetailsElement>(
          `details[data-git-layer="${item.targetLayer}"]`,
        );
        if (group) {
          group.open = true;
          group.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      });
      strip.appendChild(btn);
    }

    return strip;
  }

  /** 构建非阻塞警告与截断提示条 */
  private buildWarningsBox(warnings: string[], truncated: boolean): HTMLElement {
    const box = document.createElement('div');
    box.className = 'git-warnings-box';

    const list = [...warnings];
    if (truncated && !list.some((w) => w.includes('截取'))) {
      list.push('当前改动规模较大，部分分析结果已按保护上限截断展示');
    }

    const head = document.createElement('div');
    head.className = 'git-warnings-head';
    head.textContent = `⚠ 分析提示（${list.length}）`;
    box.appendChild(head);

    const ul = document.createElement('ul');
    ul.className = 'git-warnings-list';
    for (const w of list) {
      const li = document.createElement('li');
      li.textContent = w;
      ul.appendChild(li);
    }
    box.appendChild(ul);
    return box;
  }

  /** 构建通用可折叠分组外壳 */
  private createLayerDetails(
    layerKey: 'code' | 'flows' | 'journeys',
    title: string,
    count: number,
    forceOpen: boolean,
  ): { details: HTMLDetailsElement; body: HTMLDivElement } {
    const details = document.createElement('details');
    details.className = 'git-layer-card';
    details.dataset.gitLayer = layerKey;
    details.open = forceOpen || this.layerOpen[layerKey];

    const summary = document.createElement('summary');
    summary.className = 'git-layer-summary';

    const chevron = document.createElement('span');
    chevron.className = 'atlas-tree-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    chevron.textContent = '▸';

    const titleEl = document.createElement('span');
    titleEl.className = 'git-layer-title';
    titleEl.textContent = title;

    const badge = document.createElement('span');
    badge.className = `git-layer-count${count > 0 ? ' has-items' : ''}`;
    badge.textContent = String(count);

    summary.append(chevron, titleEl, badge);

    const body = document.createElement('div');
    body.className = 'git-layer-body';

    details.addEventListener('toggle', () => {
      if (!forceOpen) {
        this.layerOpen[layerKey] = details.open;
      }
    });

    details.append(summary, body);
    return { details, body };
  }

  /** 第一层：改动文件 + 受波及符号（含 1~2 跳 Callers）+ 受波及接口路由 */
  private buildCodeLayer(
    files: GitChangedFileImpact[],
    symbols: GitAffectedSymbolImpact[],
    routes: GitAffectedRouteImpact[],
    hasKeyword: boolean,
    rawResult: GitImpactResult,
  ): HTMLElement {
    const total = files.length + symbols.length + routes.length;
    const { details, body } = this.createLayerDetails(
      'code',
      '改动源码 · 符号与路由',
      total,
      hasKeyword,
    );

    if (total === 0) {
      body.appendChild(this.createLayerEmptyHint('当前过滤条件下无改动文件或波及符号路由'));
      return details;
    }

    // 1A. 改动文件列表
    if (files.length > 0) {
      body.appendChild(this.createSubSectionLabel(`改动文件 (${files.length})`));
      const list = document.createElement('div');
      list.className = 'git-sub-list';
      for (const file of files) {
        list.appendChild(this.buildChangedFileRow(file));
      }
      body.appendChild(list);
    }

    // 1B. 受波及符号（含 1~2 跳 Callers）
    if (symbols.length > 0) {
      body.appendChild(this.createSubSectionLabel(`受波及符号 & 调用链 (${symbols.length})`));
      const list = document.createElement('div');
      list.className = 'git-sub-list';
      for (const sym of symbols) {
        list.appendChild(this.buildAffectedSymbolCard(sym));
      }
      body.appendChild(list);
    } else if (!hasKeyword && rawResult.changedFiles.length > 0) {
      const proj = this.lastCtx?.currentProject;
      if (proj && !proj.indexed) {
        body.appendChild(
          this.createLayerEmptyHint('项目尚未建立代码索引，暂无法反查函数符号与上游调用方'),
        );
      }
    }

    // 1C. 受波及接口路由
    if (routes.length > 0) {
      body.appendChild(this.createSubSectionLabel(`受波及接口路由 (${routes.length})`));
      const list = document.createElement('div');
      list.className = 'git-sub-list';
      for (const route of routes) {
        list.appendChild(this.buildAffectedRouteRow(route));
      }
      body.appendChild(list);
    }

    return details;
  }

  /** 单行改动文件按钮：展示状态徽标、成员别名、路径与行区间，点击直接跳编辑器首行 */
  private buildChangedFileRow(file: GitChangedFileImpact): HTMLButtonElement {
    const key = `file:${file.filePath}`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `git-file-row${this.selectedItemKey === key ? ' is-selected' : ''}${file.status === 'deleted' ? ' is-deleted' : ''}`;

    const meta = FILE_STATUS_META[file.status];
    const rangeTooltip =
      file.ranges.length > 0 ? file.ranges.map(formatRangeText).join(', ') : '无具体行号';
    btn.title = `[${meta.label}] ${file.filePath}（${rangeTooltip}）${file.status === 'deleted' ? '\n文件已删除，无法打开源码' : '\n点击在编辑器中打开定位到首处改动'}`;
    btn.setAttribute('aria-label', `${meta.label} ${file.filePath} ${rangeTooltip}`);

    const statusBadge = document.createElement('span');
    statusBadge.className = `git-status-pill ${meta.cls}`;
    statusBadge.textContent = meta.code;

    const mainCol = document.createElement('span');
    mainCol.className = 'git-file-main';

    const titleLine = document.createElement('span');
    titleLine.className = 'git-file-title-line';

    if (file.memberAlias) {
      const aliasPill = document.createElement('span');
      aliasPill.className = 'git-alias-pill';
      aliasPill.textContent = file.memberAlias;
      titleLine.appendChild(aliasPill);
    }

    const { fileName, dirPath } = splitFilePathForDisplay(file.filePath, file.memberAlias);
    const nameSpan = document.createElement('span');
    nameSpan.className = 'git-file-name';
    nameSpan.textContent = fileName;
    titleLine.appendChild(nameSpan);
    mainCol.appendChild(titleLine);

    if (dirPath) {
      const dirSpan = document.createElement('span');
      dirSpan.className = 'git-file-dir';
      dirSpan.textContent = dirPath;
      mainCol.appendChild(dirSpan);
    }

    btn.append(statusBadge, mainCol);

    if (file.ranges.length > 0) {
      const rangesWrap = document.createElement('span');
      rangesWrap.className = 'git-ranges-wrap';
      for (const r of file.ranges.slice(0, 2)) {
        const pill = document.createElement('span');
        pill.className = 'git-range-pill';
        pill.textContent = formatRangeText(r);
        rangesWrap.appendChild(pill);
      }
      if (file.ranges.length > 2) {
        const more = document.createElement('span');
        more.className = 'git-range-more';
        more.textContent = `+${file.ranges.length - 2}`;
        rangesWrap.appendChild(more);
      }
      btn.appendChild(rangesWrap);
    }

    btn.addEventListener('click', () => {
      this.selectItem(key, btn);
      if (file.status === 'deleted') {
        this.lastCtx?.showToast(`文件「${file.filePath}」已被删除，无法在编辑器中打开`, 'info');
        return;
      }
      const firstLine = file.ranges[0]?.startLine;
      void this.lastCtx?.openFileInEditor(file.filePath, firstLine);
    });

    return btn;
  }

  /** 单个受波及符号卡片：点击主符号跳画布调用图，点击 1~2 跳 caller 或关联路由也可就近定位 */
  private buildAffectedSymbolCard(sym: GitAffectedSymbolImpact): HTMLElement {
    const key = `sym:${sym.uid}`;
    const card = document.createElement('div');
    card.className = `git-symbol-card${this.selectedItemKey === key ? ' is-selected' : ''}`;

    const headBtn = document.createElement('button');
    headBtn.type = 'button';
    headBtn.className = 'git-symbol-head';
    headBtn.title = `${sym.name} (${sym.kind}) · ${sym.filePath}${sym.startLine ? `:${sym.startLine}` : ''}\n点击在代码画布展开调用图`;

    const kindPill = document.createElement('span');
    kindPill.className = 'atlas-kind-pill';
    kindPill.textContent = sym.kind;

    const nameSpan = document.createElement('span');
    nameSpan.className = 'git-symbol-name';
    nameSpan.textContent = sym.name;

    headBtn.append(kindPill, nameSpan);

    if (sym.startLine) {
      const lineSpan = document.createElement('span');
      lineSpan.className = 'atlas-leaf-badge';
      lineSpan.textContent = `:${sym.startLine}`;
      headBtn.appendChild(lineSpan);
    }

    headBtn.addEventListener('click', () => {
      this.selectItem(key, card);
      void this.lastCtx?.openSymbol({
        uid: sym.uid,
        name: sym.name,
        filePath: sym.filePath,
        ...(sym.startLine && sym.startLine > 0 ? { previewLine: sym.startLine } : {}),
      });
    });

    const locDiv = document.createElement('div');
    locDiv.className = 'git-card-subpath';
    locDiv.textContent = `${sym.filePath} · ${sym.reason}`;

    card.append(headBtn, locDiv);

    // 1~2 跳上游调用方摘要芯片
    if (sym.callers.length > 0) {
      const callersWrap = document.createElement('div');
      callersWrap.className = 'git-callers-wrap';

      for (const caller of sym.callers.slice(0, 6)) {
        const canJump = Boolean(caller.uid || caller.filePath);
        const chip = document.createElement(canJump ? 'button' : 'span');
        if (chip instanceof HTMLButtonElement) {
          chip.type = 'button';
          chip.addEventListener('click', () => {
            this.selectItem(key, card);
            void this.lastCtx?.openSymbol({
              ...(caller.uid ? { uid: caller.uid } : {}),
              name: caller.name,
              ...(caller.filePath ? { filePath: caller.filePath } : {}),
              ...(caller.startLine && caller.startLine > 0
                ? { previewLine: caller.startLine }
                : {}),
            });
          });
        }
        chip.className = `git-caller-chip hop-${caller.hop}${canJump ? ' is-clickable' : ''}`;
        chip.title = `${caller.hop} 跳上游调用方：${caller.name}${caller.filePath ? ` (${caller.filePath}${caller.startLine ? `:${caller.startLine}` : ''})` : ''}`;

        const hopTag = document.createElement('span');
        hopTag.className = 'git-hop-tag';
        hopTag.textContent = `${caller.hop}跳`;

        const callerName = document.createElement('span');
        callerName.className = 'git-caller-name';
        callerName.textContent = caller.name;

        chip.append(hopTag, callerName);
        callersWrap.appendChild(chip);
      }

      if (sym.callers.length > 6) {
        const more = document.createElement('span');
        more.className = 'git-caller-more';
        more.textContent = `+${sym.callers.length - 6} 调用方`;
        callersWrap.appendChild(more);
      }
      card.appendChild(callersWrap);
    }

    // 若已反查到受波及路由，附带可点击路由芯片
    if (sym.impactedRoutes?.length) {
      const routesWrap = document.createElement('div');
      routesWrap.className = 'git-inline-routes';
      for (const routeStr of sym.impactedRoutes.slice(0, 3)) {
        const rBtn = document.createElement('button');
        rBtn.type = 'button';
        rBtn.className = 'git-inline-route-chip';
        rBtn.textContent = `↗ ${routeStr}`;
        rBtn.title = `点击在画布展开路由：${routeStr}`;
        rBtn.addEventListener('click', () => {
          this.selectItem(`route:${routeStr}`, rBtn);
          void this.lastCtx?.openRoute(routeStr);
        });
        routesWrap.appendChild(rBtn);
      }
      card.appendChild(routesWrap);
    }

    return card;
  }

  /** 单条受波及接口路由按钮：展示 HTTP 方法、路径与跨端配对提示，点击在画布展开调用图 */
  private buildAffectedRouteRow(route: GitAffectedRouteImpact): HTMLButtonElement {
    const key = `route:${route.route}`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `git-route-row${this.selectedItemKey === key ? ' is-selected' : ''}`;
    btn.title = `${route.route} (${route.handler}${route.line ? `:${route.line}` : ''})\n${route.reasons.join('；')}\n点击在代码画布展开路由调用链`;

    const top = document.createElement('span');
    top.className = 'git-route-top';

    const { method, methodClass, url } = parseRoutePillInfo(route.route, route.method);
    const pill = document.createElement('span');
    pill.className = `http-pill ${methodClass}`;
    pill.textContent = method;

    const urlSpan = document.createElement('span');
    urlSpan.className = 'git-route-url';
    urlSpan.textContent = url;
    top.append(pill, urlSpan);

    if (route.pairedBackendRoute || route.pairedFrontendApis?.length) {
      const paired = document.createElement('span');
      paired.className = 'paired-pill';
      paired.textContent = '跨端配对';
      top.appendChild(paired);
    }

    const sub = document.createElement('span');
    sub.className = 'git-card-subpath';
    const fnSuffix = route.fnName ? ` · ${route.fnName}()` : '';
    const lineSuffix = route.line ? `:${route.line}` : '';
    sub.textContent = `${route.handler}${lineSuffix}${fnSuffix}`;

    const reason = document.createElement('span');
    reason.className = 'git-reason-text';
    reason.textContent = route.reasons[0] || '直接或通过调用链受波及';

    btn.append(top, sub, reason);
    btn.addEventListener('click', () => {
      this.selectItem(key, btn);
      void this.lastCtx?.openRoute(route.route);
    });
    return btn;
  }

  /** 第二层：受波及功能路线卡片，点击直接切到「功能路线」Tab 并高亮定位 */
  private buildFlowsLayer(flows: GitAffectedFlowImpact[], hasKeyword: boolean): HTMLElement {
    const { details, body } = this.createLayerDetails(
      'flows',
      '受波及功能路线',
      flows.length,
      hasKeyword,
    );

    if (flows.length === 0) {
      body.appendChild(
        this.createLayerEmptyHint(
          hasKeyword ? '当前过滤条件下无受波及功能路线' : '暂无已沉淀的功能路线被本次改动波及',
        ),
      );
      return details;
    }

    const list = document.createElement('div');
    list.className = 'git-sub-list';

    for (const flow of flows) {
      const key = `flow:${flow.flowId}`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `git-flow-card${this.selectedItemKey === key ? ' is-selected' : ''}`;
      btn.title = `${flow.domainPath.join(' / ')} → ${flow.title}\n点击切换到「功能路线」并高亮聚焦`;

      const head = document.createElement('span');
      head.className = 'git-card-meta-row';

      const domain = document.createElement('span');
      domain.className = 'git-domain-crumb';
      domain.textContent = flow.domainPath.join(' / ') || '未分组业务';

      const lvl = document.createElement('span');
      const isOutline = flow.detailLevel === 'outline';
      lvl.className = `git-level-pill${isOutline ? ' is-outline' : ' is-detailed'}`;
      lvl.textContent = isOutline ? '骨架' : '已深挖';

      head.append(domain, lvl);

      const title = document.createElement('span');
      title.className = 'git-card-title';
      title.textContent = flow.title;

      btn.append(head, title);

      if (flow.matchedStepTitles?.length) {
        const stepsWrap = document.createElement('span');
        stepsWrap.className = 'git-step-chips';
        for (const st of flow.matchedStepTitles.slice(0, 3)) {
          const chip = document.createElement('span');
          chip.className = 'git-step-chip';
          chip.textContent = st;
          stepsWrap.appendChild(chip);
        }
        if (flow.matchedStepTitles.length > 3) {
          const more = document.createElement('span');
          more.className = 'git-caller-more';
          more.textContent = `+${flow.matchedStepTitles.length - 3}`;
          stepsWrap.appendChild(more);
        }
        btn.appendChild(stepsWrap);
      }

      if (flow.reasons.length > 0) {
        const reason = document.createElement('span');
        reason.className = 'git-reason-text';
        reason.textContent = flow.reasons[0];
        btn.appendChild(reason);
      }

      btn.addEventListener('click', () => {
        this.selectItem(key, btn);
        this.lastCtx?.jumpToBusinessFlow(flow.flowId, flow.matchedStepIds[0]);
      });

      list.appendChild(btn);
    }

    body.appendChild(list);
    return details;
  }

  /** 第三层：受波及业务主线节点，点击直接切到「业务路线」Tab 并高亮聚焦对应环节 */
  private buildJourneysLayer(
    journeys: GitAffectedJourneyImpact[],
    hasKeyword: boolean,
  ): HTMLElement {
    const { details, body } = this.createLayerDetails(
      'journeys',
      '受波及业务主线节点',
      journeys.length,
      hasKeyword,
    );

    if (journeys.length === 0) {
      body.appendChild(
        this.createLayerEmptyHint(
          hasKeyword ? '当前过滤条件下无受波及业务主线' : '暂无已沉淀的端到端业务主线受本次改动影响',
        ),
      );
      return details;
    }

    const list = document.createElement('div');
    list.className = 'git-sub-list';

    for (const j of journeys) {
      const card = document.createElement('div');
      card.className = 'git-journey-card';

      const headBtn = document.createElement('button');
      headBtn.type = 'button';
      headBtn.className = 'git-journey-head';
      headBtn.title = `点击切换到「业务路线」并聚焦「${j.title}」`;

      const badgesRow = document.createElement('span');
      badgesRow.className = 'git-card-meta-row';

      const catBadge = document.createElement('span');
      catBadge.className = `journey-cat-badge cat-${j.category}`;
      catBadge.textContent = JOURNEY_CATEGORY_LABELS[j.category] || j.category;
      badgesRow.appendChild(catBadge);

      if (j.entityName) {
        const entBadge = document.createElement('span');
        entBadge.className = 'journey-meta-chip';
        entBadge.textContent = j.entityName;
        badgesRow.appendChild(entBadge);
      }

      const jumpHint = document.createElement('span');
      jumpHint.className = 'git-jump-hint';
      jumpHint.textContent = '查看主线 →';
      badgesRow.appendChild(jumpHint);

      const title = document.createElement('span');
      title.className = 'git-card-title';
      title.textContent = j.title;

      headBtn.append(badgesRow, title);
      headBtn.addEventListener('click', () => {
        this.lastCtx?.jumpToBusinessJourney(j.journeyId, j.matchedNodeIds[0]);
      });

      card.appendChild(headBtn);

      if (j.matchedNodes.length > 0) {
        const nodesWrap = document.createElement('div');
        nodesWrap.className = 'git-journey-nodes';

        for (const node of j.matchedNodes) {
          const nodeKey = `jnode:${j.journeyId}:${node.nodeId}`;
          const nodeBtn = document.createElement('button');
          nodeBtn.type = 'button';
          nodeBtn.className = `git-journey-node-btn${this.selectedItemKey === nodeKey ? ' is-selected' : ''}`;
          nodeBtn.title = `点击跳转到「业务路线」并聚焦环节「${node.title}」`;

          const left = document.createElement('span');
          left.className = 'git-journey-node-main';

          const dot = document.createElement('span');
          dot.className = 'git-node-dot';
          dot.setAttribute('aria-hidden', 'true');

          const nTitle = document.createElement('span');
          nTitle.className = 'git-journey-node-title';
          nTitle.textContent = node.title;
          left.append(dot, nTitle);

          const right = document.createElement('span');
          right.className = 'git-journey-node-tag';
          if (node.linkedFlowIds?.length) {
            right.textContent = `${node.linkedFlowIds.length} 关联功能`;
          } else if (node.matchedFiles?.length) {
            right.textContent = `${node.matchedFiles.length} 直挂源码`;
          } else {
            right.textContent = '定位';
          }

          nodeBtn.append(left, right);
          nodeBtn.addEventListener('click', () => {
            this.selectItem(nodeKey, nodeBtn);
            this.lastCtx?.jumpToBusinessJourney(j.journeyId, node.nodeId);
          });
          nodesWrap.appendChild(nodeBtn);
        }

        card.appendChild(nodesWrap);
      }

      if (j.reasons.length > 0) {
        const reason = document.createElement('div');
        reason.className = 'git-reason-text';
        reason.textContent = j.reasons[0];
        card.appendChild(reason);
      }

      list.appendChild(card);
    }

    body.appendChild(list);
    return details;
  }

  private createSubSectionLabel(text: string): HTMLElement {
    const el = document.createElement('div');
    el.className = 'git-subsection-label';
    el.textContent = text;
    return el;
  }

  private createLayerEmptyHint(text: string): HTMLElement {
    const el = document.createElement('div');
    el.className = 'git-layer-empty';
    el.textContent = text;
    return el;
  }

  private createEmptyCard(
    title: string,
    desc: string,
    actions: Array<{ label: string; primary?: boolean; onClick: () => void }> = [],
  ): HTMLElement {
    const card = document.createElement('div');
    card.className = 'git-empty-card';

    const h = document.createElement('div');
    h.className = 'git-empty-title';
    h.textContent = title;

    const p = document.createElement('p');
    p.className = 'git-empty-desc';
    p.textContent = desc;

    card.append(h, p);

    if (actions.length > 0) {
      const row = document.createElement('div');
      row.className = 'git-empty-actions';
      for (const act of actions) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = act.primary ? 'btn-primary btn-xs' : 'btn-ghost btn-xs';
        btn.textContent = act.label;
        btn.addEventListener('click', act.onClick);
        row.appendChild(btn);
      }
      card.appendChild(row);
    }
    return card;
  }

  /** 更新本地条目高亮选中态，避免整块重绘丢失滚动位置 */
  private selectItem(key: string, el: HTMLElement): void {
    this.selectedItemKey = key;
    for (const prev of this.bodyEl.querySelectorAll('.is-selected')) {
      prev.classList.remove('is-selected');
    }
    el.classList.add('is-selected');
  }

  /** 拼装 Markdown 影响面摘要并通过 ReferenceList 附带或直接发送给当前对话 */
  private async handleAttachForPrReview(sendImmediately: boolean): Promise<void> {
    const ctx = this.lastCtx;
    const res = this.result;
    if (!ctx || !res) return;

    const projectName = ctx.activeGroup?.name || ctx.currentProject?.name;
    const markdown = formatGitImpactMarkdown(res, {
      projectName,
      activeGroup: ctx.activeGroup,
    });
    const modeLabel = GIT_MODE_LABELS[res.mode];
    const summaryText = `${modeLabel}：${res.summary.changedFiles} 文件 / ${res.summary.affectedSymbols} 符号 / ${res.summary.affectedRoutes} 路由 / ${res.summary.affectedFlows} 功能 / ${res.summary.affectedJourneys} 主线`;

    if (sendImmediately && this.canSendMessage()) {
      const sent = await this.bridge.sendMessage(markdown);
      if (sent) {
        ctx.showToast('已发送 Git 影响面自检上下文给当前对话', 'success');
        return;
      }
    }

    if (!sendImmediately && this.canUpdateModelContext()) {
      ctx.attachReference({
        label: `PR 影响面 (${modeLabel})`,
        text: summaryText,
        context: markdown,
      });
      return;
    }

    if (this.canSendMessage()) {
      const sent = await this.bridge.sendMessage(markdown);
      if (sent) {
        ctx.showToast('已发送 Git 影响面自检上下文给当前对话', 'success');
        return;
      }
    }

    // 独立全屏视图无对话能力时打开导出弹窗供一键复制
    ctx.openExportModal('Git 改动影响面雷达（复制给 AI 做 PR 自检）', markdown);
  }

  /** 将结构化 Markdown 影响面摘要复制到剪贴板 */
  private async handleCopyMarkdown(): Promise<void> {
    const ctx = this.lastCtx;
    const res = this.result;
    if (!ctx || !res) return;
    const markdown = formatGitImpactMarkdown(res, {
      projectName: ctx.activeGroup?.name || ctx.currentProject?.name,
      activeGroup: ctx.activeGroup,
    });
    const copied = await copyTextToClipboard(
      markdown,
      '已复制 Git 影响面 Markdown 上下文',
      ctx.showToast,
    );
    if (!copied) {
      ctx.openExportModal('Git 改动影响面雷达（复制给 AI 做 PR 自检）', markdown);
    }
  }
}
