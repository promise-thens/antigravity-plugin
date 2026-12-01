/** 视口状态快照，用于在热刷新重绘期间锁住用户当前的缩放与平移位置 */
export interface ViewportSnapshot {
  scale: number;
  tx: number;
  ty: number;
  userAdjusted: boolean;
}

/** 世界坐标系下的矩形区域（用于节点聚焦定位） */
export interface ViewportRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 自适应居中的留白与缩放限制配置 */
export interface ViewportFitOptions {
  padding?: number;
  paddingTop?: number;
  paddingRight?: number;
  paddingBottom?: number;
  paddingLeft?: number;
  minScale?: number;
  maxScale?: number;
  /** 当内容高度小于可用高度时，垂直居中偏移占可用高度的上限比例 */
  verticalAlignCapRatio?: number;
}

/** 平滑聚焦矩形区域的可选参数 */
export interface FocusRectOptions {
  /** 目标中心点在视口宽度的比例（默认 0.5） */
  anchorXRatio?: number;
  /** 目标中心点在视口高度的比例（默认 0.5） */
  anchorYRatio?: number;
  /** 若当前缩放低于此阈值，自动放大到目标清晰度 */
  minScale?: number;
  /** 低于 minScale 时的目标放大比例（默认与 minScale 一致） */
  bumpToScale?: number;
  /** 聚焦时允许的最大缩放比例 */
  maxScale?: number;
  /** 是否启用平缓补间动画（默认 true，自动尊重 prefers-reduced-motion） */
  animate?: boolean;
  /** 动画持续时间（毫秒，默认 220） */
  durationMs?: number;
}

/** 统一画布导出元信息（供导出工具栏与服务端落盘拼接文件名和标题） */
export interface CanvasExportMeta {
  title: string;
  kind: 'code-graph' | 'business-mindmap' | 'business-journey';
  worldW: number;
  worldH: number;
  hasContent: boolean;
  suggestedFileName: string;
}

/** CanvasViewport 初始化配置 */
export interface CanvasViewportOptions {
  initialScale?: number;
  initialTx?: number;
  initialTy?: number;
  minScale?: number;
  maxScale?: number;
  fallbackSize?: { width: number; height: number };
  minViewSize?: { width: number; height: number };
  /** 忽略画布拖拽手势的节点选择器（例如卡片节点本身） */
  ignoreDragSelector?: string;
  /** 默认或动态计算的自适应居中配置 */
  fitOptions?: ViewportFitOptions | (() => ViewportFitOptions);
  /** ResizeObserver 回调时判断是否允许自动适应画布 */
  canAutoFit?: () => boolean;
  /** 点击画布空白处（非拖拽）时的回调 */
  onBlankClick?: (event: PointerEvent) => void;
}

/**
 * 公共 SVG 画布视口控制器：
 * 统一接管三大画布的缩放平移状态、指针拖拽、滚轮/触控板手势、自适应居中、平滑聚焦与快照恢复，
 * 消除重复交互逻辑并支持热刷新无跳变体验。
 */
export class CanvasViewport {
  private readonly host: HTMLElement;
  private readonly svg: SVGSVGElement;
  private readonly viewportGroup: SVGGElement;
  private readonly options: CanvasViewportOptions;

  private readonly minScale: number;
  private readonly maxScale: number;
  private readonly fallbackSize: { width: number; height: number };
  private readonly minViewSize: { width: number; height: number };

  private scale: number;
  private tx: number;
  private ty: number;
  private worldW = 800;
  private worldH = 500;

  private dragging = false;
  private dragMoved = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragStartTx = 0;
  private dragStartTy = 0;
  private userAdjusted = false;
  private animFrame = 0;
  private resizeObserver?: ResizeObserver;

  private readonly handlePointerDown: (ev: PointerEvent) => void;
  private readonly handlePointerMove: (ev: PointerEvent) => void;
  private readonly handlePointerEnd: (ev: PointerEvent) => void;
  private readonly handleWheel: (ev: WheelEvent) => void;

  constructor(
    host: HTMLElement,
    svg: SVGSVGElement,
    viewportGroup: SVGGElement,
    options: CanvasViewportOptions = {},
  ) {
    this.host = host;
    this.svg = svg;
    this.viewportGroup = viewportGroup;
    this.options = options;

    this.scale = options.initialScale ?? 1;
    this.tx = options.initialTx ?? 24;
    this.ty = options.initialTy ?? 24;
    this.minScale = options.minScale ?? 0.24;
    this.maxScale = options.maxScale ?? 2.2;
    this.fallbackSize = options.fallbackSize ?? { width: 720, height: 460 };
    this.minViewSize = options.minViewSize ?? { width: 280, height: 220 };

    // 绑定拖拽平移：仅在左键点中非节点区域时激活，并用 3px 阈值区分点击与拖动
    this.handlePointerDown = (ev: PointerEvent) => {
      if (ev.button !== 0) return;
      const target = ev.target as Element | null;
      if (this.options.ignoreDragSelector && target?.closest(this.options.ignoreDragSelector)) {
        return;
      }
      this.cancelAnimation();
      this.dragging = true;
      this.dragMoved = false;
      this.dragStartX = ev.clientX;
      this.dragStartY = ev.clientY;
      this.dragStartTx = this.tx;
      this.dragStartTy = this.ty;
      this.svg.setPointerCapture(ev.pointerId);
      this.svg.classList.add('is-dragging');
    };

    this.handlePointerMove = (ev: PointerEvent) => {
      if (!this.dragging) return;
      const dx = ev.clientX - this.dragStartX;
      const dy = ev.clientY - this.dragStartY;
      // 未超过 3px 阈值前视为潜在点击，不触发微抖位移
      if (!this.dragMoved) {
        if (Math.abs(dx) <= 3 && Math.abs(dy) <= 3) return;
        this.dragMoved = true;
        this.userAdjusted = true;
      }
      this.tx = this.dragStartTx + dx;
      this.ty = this.dragStartTy + dy;
      this.applyTransform();
    };

    this.handlePointerEnd = (ev: PointerEvent) => {
      if (!this.dragging) return;
      this.dragging = false;
      this.svg.classList.remove('is-dragging');
      if (this.svg.hasPointerCapture(ev.pointerId)) {
        this.svg.releasePointerCapture(ev.pointerId);
      }
      const target = ev.target as Element | null;
      const hitIgnored = Boolean(
        this.options.ignoreDragSelector && target?.closest(this.options.ignoreDragSelector),
      );
      if (!this.dragMoved && !hitIgnored) {
        this.options.onBlankClick?.(ev);
      }
    };

    // 绑定滚轮与触控板手势：兼容鼠标滚轮缩放，同时支持双指捏合(ctrlKey)与双指横向平移(deltaX)
    this.handleWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      this.cancelAnimation();
      this.userAdjusted = true;

      if (ev.ctrlKey) {
        if (ev.deltaY === 0) return;
        const rect = this.svg.getBoundingClientRect();
        const clampedDelta = Math.max(-60, Math.min(60, ev.deltaY));
        const factor = Math.exp(-clampedDelta * 0.01);
        this.zoomBy(factor, {
          x: ev.clientX - rect.left,
          y: ev.clientY - rect.top,
        });
        return;
      }

      if (Math.abs(ev.deltaX) > 0) {
        this.tx -= ev.deltaX;
        this.ty -= ev.deltaY;
        this.applyTransform();
        return;
      }

      if (ev.deltaY === 0) return;
      const rect = this.svg.getBoundingClientRect();
      const factor = ev.deltaY < 0 ? 1.12 : 0.89;
      this.zoomBy(factor, {
        x: ev.clientX - rect.left,
        y: ev.clientY - rect.top,
      });
    };

    this.svg.addEventListener('pointerdown', this.handlePointerDown);
    this.svg.addEventListener('pointermove', this.handlePointerMove);
    this.svg.addEventListener('pointerup', this.handlePointerEnd);
    this.svg.addEventListener('pointercancel', this.handlePointerEnd);
    this.svg.addEventListener('wheel', this.handleWheel, { passive: false });

    // 容器尺寸变动且用户未手动调整视口时自动居中适配
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (!this.userAdjusted && (this.options.canAutoFit?.() ?? true)) {
          this.fit();
        }
      });
      this.resizeObserver.observe(this.host);
    }

    this.applyTransform();
  }

  /** 更新画布内容的世界坐标系尺寸，并同步记录到 SVG 属性供导出兜底计算 */
  setWorldSize(width: number, height: number): void {
    this.worldW = Math.max(1, width);
    this.worldH = Math.max(1, height);
    this.svg.setAttribute('data-world-w', String(Math.ceil(this.worldW)));
    this.svg.setAttribute('data-world-h', String(Math.ceil(this.worldH)));
  }

  /** 获取当前记录的世界坐标系尺寸 */
  getWorldSize(): { width: number; height: number } {
    return { width: this.worldW, height: this.worldH };
  }

  /** 重置手动调整标记（通常在切换图谱重新居中渲染时调用） */
  resetUserAdjusted(): void {
    this.userAdjusted = false;
  }

  /** 查询用户是否已经手动拖拽/缩放过当前视口 */
  isUserAdjusted(): boolean {
    return this.userAdjusted;
  }

  /** 获取当前视口快照（用于热刷新重绘前保存用户视野位置） */
  getSnapshot(): ViewportSnapshot {
    return {
      scale: this.scale,
      tx: this.tx,
      ty: this.ty,
      userAdjusted: this.userAdjusted,
    };
  }

  /** 恢复先前的视口快照，锁住缩放与偏移防止重绘跳动 */
  restoreSnapshot(snap: ViewportSnapshot | null | undefined): void {
    if (!snap) return;
    this.cancelAnimation();
    if (Number.isFinite(snap.scale) && snap.scale > 0) {
      this.scale = Math.max(this.minScale, Math.min(this.maxScale, snap.scale));
    }
    if (Number.isFinite(snap.tx)) this.tx = snap.tx;
    if (Number.isFinite(snap.ty)) this.ty = snap.ty;
    if (typeof snap.userAdjusted === 'boolean') {
      this.userAdjusted = snap.userAdjusted;
    }
    this.applyTransform();
  }

  /** 将当前视口变换参数写入 SVG <g> transform 属性 */
  applyTransform(): void {
    this.viewportGroup.setAttribute(
      'transform',
      `translate(${this.tx}, ${this.ty}) scale(${this.scale})`,
    );
  }

  /** 中断正在进行的聚焦居中补间动画，避免和交互手势抢占状态 */
  cancelAnimation(): void {
    if (this.animFrame) {
      cancelAnimationFrame(this.animFrame);
      this.animFrame = 0;
    }
  }

  /** 以指定点（缺省为视口中心）为中心按倍率缩放 */
  zoomBy(factor: number, center?: { x: number; y: number }): void {
    if (!Number.isFinite(factor) || factor <= 0) return;
    this.cancelAnimation();
    this.userAdjusted = true;

    const rect = this.svg.getBoundingClientRect();
    const cx = center ? center.x : (rect.width || this.host.clientWidth || this.fallbackSize.width) / 2;
    const cy = center ? center.y : (rect.height || this.host.clientHeight || this.fallbackSize.height) / 2;

    const nextScale = Math.max(this.minScale, Math.min(this.maxScale, this.scale * factor));
    const ratio = nextScale / this.scale;
    this.tx = cx - (cx - this.tx) * ratio;
    this.ty = cy - (cy - this.ty) * ratio;
    this.scale = nextScale;
    this.applyTransform();
  }

  /** 按当前世界尺寸与安全留白计算自适应缩放和居中偏移 */
  fit(paddingOrOptions?: number | ViewportFitOptions): void {
    this.cancelAnimation();

    const baseOpts =
      typeof this.options.fitOptions === 'function'
        ? this.options.fitOptions()
        : (this.options.fitOptions ?? {});
    const overrideOpts: ViewportFitOptions =
      typeof paddingOrOptions === 'number'
        ? { padding: paddingOrOptions }
        : (paddingOrOptions ?? {});
    const merged: ViewportFitOptions = { ...baseOpts, ...overrideOpts };

    const defaultPad = merged.padding ?? 20;
    const padTop = merged.paddingTop ?? defaultPad;
    const padRight = merged.paddingRight ?? defaultPad;
    const padBottom = merged.paddingBottom ?? defaultPad;
    const padLeft = merged.paddingLeft ?? defaultPad;

    const rect = this.svg.getBoundingClientRect();
    const viewW = Math.max(
      this.minViewSize.width,
      rect.width || this.host.clientWidth || this.fallbackSize.width,
    );
    const viewH = Math.max(
      this.minViewSize.height,
      rect.height || this.host.clientHeight || this.fallbackSize.height,
    );

    const availW = Math.max(180, viewW - padLeft - padRight);
    const availH = Math.max(140, viewH - padTop - padBottom);

    const scaleX = availW / Math.max(1, this.worldW);
    const scaleY = availH / Math.max(1, this.worldH);
    const rawFit = Math.min(scaleX, scaleY);
    const fitMin = merged.minScale ?? this.minScale;
    const fitMax = merged.maxScale ?? 1.05;
    const clampedFit = Math.max(fitMin, Math.min(fitMax, rawFit));
    this.scale = Math.max(this.minScale, Math.min(this.maxScale, clampedFit));

    const contentW = this.worldW * this.scale;
    const contentH = this.worldH * this.scale;

    this.tx = contentW > availW ? padLeft : padLeft + (availW - contentW) / 2;
    if (contentH > availH) {
      this.ty = padTop;
    } else {
      const centerOffset = (availH - contentH) / 2;
      const cappedOffset =
        merged.verticalAlignCapRatio !== undefined
          ? Math.min(centerOffset, availH * merged.verticalAlignCapRatio)
          : centerOffset;
      this.ty = padTop + Math.max(0, cappedOffset);
    }

    this.applyTransform();
  }

  /** 将世界坐标矩形平滑居中定位到视口中，自动兼容系统减弱动态效果偏好 */
  focusRect(rect: ViewportRect, options: FocusRectOptions = {}): void {
    const svgRect = this.svg.getBoundingClientRect();
    const viewW = Math.max(
      this.minViewSize.width,
      svgRect.width || this.host.clientWidth || this.fallbackSize.width,
    );
    const viewH = Math.max(
      this.minViewSize.height,
      svgRect.height || this.host.clientHeight || this.fallbackSize.height,
    );

    this.cancelAnimation();
    this.userAdjusted = true;

    const anchorX = viewW * (options.anchorXRatio ?? 0.5);
    const anchorY = viewH * (options.anchorYRatio ?? 0.5);
    const minTargetScale = options.minScale ?? 0.72;
    const bumpTargetScale = options.bumpToScale ?? minTargetScale;
    const maxTargetScale = options.maxScale ?? 1.5;

    let targetScale = this.scale < minTargetScale ? bumpTargetScale : Math.min(maxTargetScale, this.scale);
    targetScale = Math.max(this.minScale, Math.min(this.maxScale, targetScale));

    const targetCx = rect.x + rect.w / 2;
    const targetCy = rect.y + rect.h / 2;
    const targetTx = anchorX - targetCx * targetScale;
    const targetTy = anchorY - targetCy * targetScale;

    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const distance = Math.hypot(targetTx - this.tx, targetTy - this.ty);
    const scaleDelta = Math.abs(targetScale - this.scale);

    // 无动画模式、减弱动态效果、容器尚无测量宽度或距离极近时直接落位
    if (
      options.animate === false ||
      reducedMotion ||
      svgRect.width === 0 ||
      (distance < 2 && scaleDelta < 0.01)
    ) {
      this.scale = targetScale;
      this.tx = targetTx;
      this.ty = targetTy;
      this.applyTransform();
      return;
    }

    const startScale = this.scale;
    const startCx = (anchorX - this.tx) / startScale;
    const startCy = (anchorY - this.ty) / startScale;
    const startTime = performance.now();
    const duration = Math.max(60, options.durationMs ?? 220);

    const tick = (now: number) => {
      const progress = Math.min(1, (now - startTime) / duration);
      // 沿世界坐标直线插值视口锚点并套用 ease-out cubic，确保缩放与平移同步无漂移
      const eased = 1 - Math.pow(1 - progress, 3);
      const curScale = startScale + (targetScale - startScale) * eased;
      const curCx = startCx + (targetCx - startCx) * eased;
      const curCy = startCy + (targetCy - startCy) * eased;
      this.scale = curScale;
      this.tx = anchorX - curCx * curScale;
      this.ty = anchorY - curCy * curScale;
      this.applyTransform();

      if (progress < 1) {
        this.animFrame = requestAnimationFrame(tick);
      } else {
        this.animFrame = 0;
      }
    };

    this.animFrame = requestAnimationFrame(tick);
  }

  /** 清理事件监听器、ResizeObserver 与动画帧资源 */
  dispose(): void {
    this.cancelAnimation();
    this.resizeObserver?.disconnect();
    this.svg.removeEventListener('pointerdown', this.handlePointerDown);
    this.svg.removeEventListener('pointermove', this.handlePointerMove);
    this.svg.removeEventListener('pointerup', this.handlePointerEnd);
    this.svg.removeEventListener('pointercancel', this.handlePointerEnd);
    this.svg.removeEventListener('wheel', this.handleWheel);
  }
}
