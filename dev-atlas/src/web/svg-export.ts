const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';

/** 允许扫描并内联到导出 SVG 的主题 CSS 变量前缀 */
const EXPORT_VAR_PREFIXES = [
  '--bg-',
  '--fg-',
  '--border-',
  '--bd-',
  '--node-',
  '--edge-',
  '--hl-',
  '--font-',
  '--atlas-',
  '--card-',
  '--canvas-',
  '--ring-',
  '--radius-',
] as const;

/** 保底变量列表，确保即使 CSSOM 未枚举到自定义属性也能从 getComputedStyle 读取 */
const FALLBACK_THEME_VARS: Record<'light' | 'dark', Record<string, string>> = {
  light: {
    '--bg-app': '#f6f7f9',
    '--bg-chrome': '#ffffff',
    '--bg-editor': '#ffffff',
    '--bg-elevated': '#f8fafc',
    '--bg-subtle': '#f1f5f9',
    '--bg-canvas': '#f5f7fb',
    '--bg-warning': 'rgba(245, 158, 11, 0.16)',
    '--fg-primary': '#0f172a',
    '--fg-secondary': '#475569',
    '--fg-tertiary': '#64748b',
    '--fg-muted': '#64748b',
    '--fg-accent': '#2563eb',
    '--fg-on-accent': '#ffffff',
    '--fg-danger': '#dc2626',
    '--fg-success': '#16a34a',
    '--fg-warning': '#d97706',
    '--border-subtle': 'rgba(15, 23, 42, 0.09)',
    '--border-strong': 'rgba(15, 23, 42, 0.16)',
    '--bd-subtle': 'rgba(15, 23, 42, 0.09)',
    '--bd-primary': 'rgba(15, 23, 42, 0.16)',
    '--bd-warning': 'rgba(217, 119, 6, 0.45)',
    '--node-card-bg': '#ffffff',
    '--node-card-stroke': '#dbe3ee',
    '--edge-stroke': '#94a3b8',
    '--edge-active': '#2563eb',
    '--font-sans':
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
    '--font-mono':
      'ui-monospace, "SF Mono", Menlo, Monaco, Consolas, "JetBrains Mono", monospace',
  },
  dark: {
    '--bg-app': '#0e131b',
    '--bg-chrome': '#141a24',
    '--bg-editor': '#10151e',
    '--bg-elevated': '#1a2230',
    '--bg-subtle': '#1e2838',
    '--bg-canvas': '#0d121a',
    '--bg-warning': 'rgba(251, 191, 36, 0.2)',
    '--fg-primary': '#e5ecf5',
    '--fg-secondary': '#9aa9be',
    '--fg-tertiary': '#7f91aa',
    '--fg-muted': '#78889e',
    '--fg-accent': '#60a5fa',
    '--fg-on-accent': '#09111f',
    '--fg-danger': '#f87171',
    '--fg-success': '#4ade80',
    '--fg-warning': '#fbbf24',
    '--border-subtle': 'rgba(255, 255, 255, 0.09)',
    '--border-strong': 'rgba(255, 255, 255, 0.17)',
    '--bd-subtle': 'rgba(255, 255, 255, 0.09)',
    '--bd-primary': 'rgba(255, 255, 255, 0.17)',
    '--bd-warning': 'rgba(251, 191, 36, 0.55)',
    '--node-card-bg': '#17202e',
    '--node-card-stroke': '#2a374c',
    '--edge-stroke': '#475569',
    '--edge-active': '#60a5fa',
    '--font-sans':
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
    '--font-mono':
      'ui-monospace, "SF Mono", Menlo, Monaco, Consolas, "JetBrains Mono", monospace',
  },
};

/** serializeStandaloneSvg 配置项 */
export interface SerializeSvgOptions {
  /** 可选导出图标题，将写入独立 SVG 的 <title> 元素 */
  title?: string;
  /** 图形四周边距留白（默认 24px） */
  padding?: number;
  /** 当 DOM 隐藏导致 getBBox 不可用时的兜底内容宽度 */
  fallbackWidth?: number;
  /** 当 DOM 隐藏导致 getBBox 不可用时的兜底内容高度 */
  fallbackHeight?: number;
}

/** 独立 SVG 序列化输出 */
export interface SerializedSvgResult {
  svgText: string;
  width: number;
  height: number;
}

/** 清洗导出文件名，替换不合法路径字符，供前端默认下载或服务端落盘使用 */
export function sanitizeExportFileName(
  rawName: string,
  fallback = 'dev-atlas-diagram',
): string {
  const cleaned = (rawName || '')
    .trim()
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 80);
  return cleaned || fallback;
}

/** 判断当前页面是否处于深色主题 */
function detectDarkTheme(): boolean {
  if (typeof document === 'undefined') return false;
  const theme = document.documentElement.getAttribute('data-theme');
  if (theme === 'dark') return true;
  if (theme === 'light') return false;
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  );
}

function isExportVarName(name: string): boolean {
  return EXPORT_VAR_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** 递归遍历样式表收集自定义 CSS 变量名（兜底部分浏览器 getComputedStyle 不列举自定义属性的情况） */
function collectVarNamesFromStyleSheets(out: Set<string>): void {
  if (typeof document === 'undefined' || !document.styleSheets) return;
  const visitRules = (rules: CSSRuleList | undefined) => {
    if (!rules) return;
    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i];
      if ('style' in rule && rule.style) {
        const style = (rule as CSSStyleRule).style;
        for (let j = 0; j < style.length; j += 1) {
          const prop = style[j];
          if (prop && isExportVarName(prop)) {
            out.add(prop);
          }
        }
      }
      if ('cssRules' in rule) {
        try {
          visitRules((rule as CSSGroupingRule).cssRules);
        } catch {
          // 忽略不可访问的跨源样式表规则
        }
      }
    }
  };

  for (let i = 0; i < document.styleSheets.length; i += 1) {
    try {
      visitRules(document.styleSheets[i].cssRules);
    } catch {
      // 忽略权限受限的样式表
    }
  }
}

/**
 * 扫描并读取当前生效浅/深色主题下的 CSS 变量：
 * 结合 getComputedStyle(document.documentElement)、CSSOM 规则扫描与保底默认色板。
 */
function collectActiveThemeVariables(isDark: boolean): Record<string, string> {
  const defaults = isDark ? FALLBACK_THEME_VARS.dark : FALLBACK_THEME_VARS.light;
  const names = new Set<string>(Object.keys(defaults));

  if (typeof document !== 'undefined') {
    collectVarNamesFromStyleSheets(names);
    const computed = getComputedStyle(document.documentElement);
    for (let i = 0; i < computed.length; i += 1) {
      const prop = computed[i];
      if (prop && isExportVarName(prop)) {
        names.add(prop);
      }
    }

    const result: Record<string, string> = {};
    for (const name of Array.from(names).sort()) {
      const value = computed.getPropertyValue(name).trim();
      if (value) {
        result[name] = value;
      } else if (defaults[name]) {
        result[name] = defaults[name];
      }
    }
    return result;
  }

  return { ...defaults };
}

/** 解析表达式中的 var(--name, fallback) 为当前主题下真实生效的值 */
function resolveCssVarValue(
  expr: string,
  vars: Record<string, string>,
  depth = 0,
): string {
  if (!expr || depth > 4 || !expr.includes('var(')) return expr;
  const replaced = expr.replace(
    /var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,\s*([^()]+(?:\([^()]*\)[^()]*)*))?\)/g,
    (_m, varName: string, fallback?: string) => {
      const val = vars[varName];
      if (val) return val;
      return fallback ? fallback.trim() : '';
    },
  );
  return replaced === expr ? expr : resolveCssVarValue(replaced, vars, depth + 1);
}

/** 解析常见 hex / rgb / rgba / transparent 颜色字符串用于混合计算，避免导出 SVG 依赖 color-mix */
function parseRgba(colorStr: string): [number, number, number, number] | null {
  const s = colorStr.trim().toLowerCase();
  if (!s) return null;
  if (s === 'transparent') return [0, 0, 0, 0];

  const hex = s.match(/^#([0-9a-f]{3,8})$/);
  if (hex) {
    const h = hex[1];
    if (h.length === 3 || h.length === 4) {
      const r = parseInt(h[0] + h[0], 16);
      const g = parseInt(h[1] + h[1], 16);
      const b = parseInt(h[2] + h[2], 16);
      const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
      return [r, g, b, a];
    }
    if (h.length === 6 || h.length === 8) {
      const r = parseInt(h.slice(0, 2), 16);
      const g = parseInt(h.slice(2, 4), 16);
      const b = parseInt(h.slice(4, 6), 16);
      const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
      return [r, g, b, a];
    }
  }

  const rgbMatch = s.match(
    /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/,
  );
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    let a = 1;
    if (rgbMatch[4] !== undefined) {
      a = rgbMatch[4].endsWith('%')
        ? parseFloat(rgbMatch[4]) / 100
        : parseFloat(rgbMatch[4]);
    }
    if ([r, g, b, a].every(Number.isFinite)) {
      return [r, g, b, Math.max(0, Math.min(1, a))];
    }
  }
  return null;
}

/** 按 sRGB 预乘 Alpha 计算两色混合结果，确保 Figma / 飞书 / 浏览器一致还原半透明混色 */
function mixSrgb(colorA: string, weightAPercent: number, colorB: string): string {
  const a = parseRgba(colorA);
  const b = parseRgba(colorB);
  if (!a || !b) return colorA;
  const p = Math.max(0, Math.min(1, weightAPercent / 100));
  const q = 1 - p;
  const alpha = a[3] * p + b[3] * q;
  if (alpha <= 0.001) return 'transparent';
  const r = Math.round((a[0] * a[3] * p + b[0] * b[3] * q) / alpha);
  const g = Math.round((a[1] * a[3] * p + b[1] * b[3] * q) / alpha);
  const bl = Math.round((a[2] * a[3] * p + b[2] * b[3] * q) / alpha);
  if (alpha >= 0.999) {
    return `rgb(${r}, ${g}, ${bl})`;
  }
  return `rgba(${r}, ${g}, ${bl}, ${Number(alpha.toFixed(3))})`;
}

/** 构建内联进独立 SVG <defs><style> 的主题变量与三大画布核心样式 */
function buildInlineSvgStyles(vars: Record<string, string>, isDark: boolean): string {
  const v = (name: string, fallback: string) => vars[name] || fallback;
  const bgChrome = v('--bg-chrome', isDark ? '#141a24' : '#ffffff');
  const bgSubtle = v('--bg-subtle', isDark ? '#1e2838' : '#f1f5f9');
  const bgWarning = v('--bg-warning', isDark ? 'rgba(251, 191, 36, 0.2)' : 'rgba(245, 158, 11, 0.16)');
  const fgPrimary = v('--fg-primary', isDark ? '#e5ecf5' : '#0f172a');
  const fgSecondary = v('--fg-secondary', isDark ? '#9aa9be' : '#475569');
  const fgMuted = v('--fg-muted', isDark ? '#78889e' : '#64748b');
  const fgAccent = v('--fg-accent', isDark ? '#60a5fa' : '#2563eb');
  const fgOnAccent = v('--fg-on-accent', isDark ? '#09111f' : '#ffffff');
  const fgDanger = v('--fg-danger', isDark ? '#f87171' : '#dc2626');
  const fgSuccess = v('--fg-success', isDark ? '#4ade80' : '#16a34a');
  const fgWarning = v('--fg-warning', isDark ? '#fbbf24' : '#d97706');
  const borderSubtle = v('--border-subtle', isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(15, 23, 42, 0.09)');
  const borderStrong = v('--border-strong', isDark ? 'rgba(255, 255, 255, 0.17)' : 'rgba(15, 23, 42, 0.16)');
  const nodeCardBg = v('--node-card-bg', isDark ? '#17202e' : '#ffffff');
  const nodeCardStroke = v('--node-card-stroke', isDark ? '#2a374c' : '#dbe3ee');
  const edgeStroke = v('--edge-stroke', isDark ? '#475569' : '#94a3b8');
  const edgeActive = v('--edge-active', isDark ? '#60a5fa' : '#2563eb');
  const fontSans = v(
    '--font-sans',
    '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  );
  const fontMono = v(
    '--font-mono',
    'ui-monospace, "SF Mono", Menlo, Monaco, Consolas, "JetBrains Mono", monospace',
  );

  // 预先求解原样式中用到的 color-mix()，让导出的 SVG 在 Figma / 飞书 / Notion 中 100% 兼容
  const rootSubFill = mixSrgb(fgOnAccent, 82, 'transparent');
  const outlineCardStroke = mixSrgb(fgAccent, 42, nodeCardStroke);
  const seqLineStroke = mixSrgb(fgAccent, 45, 'transparent');
  const seqArrowStroke = mixSrgb(fgAccent, 70, 'transparent');

  const varLines = Object.entries(vars)
    .map(([k, val]) => `  ${k}: ${val};`)
    .join('\n');

  return [
    `:root, svg {\n  color-scheme: ${isDark ? 'dark' : 'light'};\n${varLines}\n}`,
    `svg, .atlas-svg { display: block; font-family: ${fontSans}; font-size: 13px; }`,
    `text { font-family: ${fontSans}; }`,
    // 代码路线画布（GraphCanvas）核心样式
    `.atlas-node.is-dimmed { opacity: 0.32; }`,
    `.atlas-node.is-test-node { opacity: 0.72; }`,
    `.atlas-node-card { fill: ${nodeCardBg}; stroke: ${nodeCardStroke}; stroke-width: 1.3; }`,
    `.atlas-node.is-selected .atlas-node-card { stroke: ${fgAccent}; stroke-width: 2.3; }`,
    `.atlas-node.is-unconfirmed-step .atlas-node-card { stroke: ${fgWarning}; stroke-dasharray: 5 3; }`,
    `.atlas-node.is-unconfirmed-step .atlas-node-stripe { fill: ${fgWarning}; }`,
    `.atlas-node-stripe { fill: #64748b; }`,
    `.atlas-node.role-entry .atlas-node-stripe, .atlas-node.role-consumer .atlas-node-stripe { fill: #10b981; }`,
    `.atlas-node.role-center .atlas-node-stripe { fill: #2563eb; }`,
    `.atlas-node.role-route .atlas-node-stripe { fill: #8b5cf6; }`,
    `.atlas-node.role-handler .atlas-node-stripe { fill: #0ea5e9; }`,
    `.atlas-node.role-terminal .atlas-node-stripe { fill: #f59e0b; }`,
    `.atlas-node.role-error .atlas-node-stripe { fill: #ef4444; }`,
    `.atlas-node-num-bg { fill: ${bgSubtle}; stroke: ${borderSubtle}; stroke-width: 1; }`,
    `.atlas-node-num-text { fill: ${fgSecondary}; font-size: 10.5px; font-weight: 700; }`,
    `.atlas-node-pill { fill: ${bgSubtle}; }`,
    `.atlas-node-kind { fill: ${fgSecondary}; font-size: 10px; font-weight: 700; }`,
    `.atlas-node-title { fill: ${fgPrimary}; font-size: 13px; font-weight: 700; }`,
    `.atlas-node-sub { fill: ${fgMuted}; font-size: 11px; font-family: ${fontMono}; }`,
    `.atlas-node-port { fill: ${bgChrome}; stroke: ${fgAccent}; stroke-width: 1.6; }`,
    `.atlas-edge-path { fill: none; stroke: ${edgeStroke}; stroke-width: 1.8; }`,
    `.atlas-edge.is-active .atlas-edge-path { stroke: ${edgeActive}; stroke-width: 2.5; }`,
    `.atlas-edge.edge-kind-error .atlas-edge-path { stroke: #ef4444; stroke-dasharray: 5 4; }`,
    `.atlas-edge-pill { fill: ${bgChrome}; stroke: ${borderSubtle}; stroke-width: 1; }`,
    `.atlas-edge-label { fill: ${fgSecondary}; font-size: 10px; font-weight: 600; }`,
    // 功能路线思维导图（BusinessMindMap）核心样式
    `.mm-branch-path { fill: none; stroke: ${borderStrong}; stroke-width: 1.8; }`,
    `.mm-branch-path.is-active { stroke: ${fgAccent}; stroke-width: 2.3; }`,
    `.mm-branch-path.is-error { stroke: rgba(220, 38, 38, 0.55); stroke-dasharray: 5 4; }`,
    `.mm-card { fill: ${nodeCardBg}; stroke: ${nodeCardStroke}; stroke-width: 1.2; }`,
    `.mm-node.is-selected .mm-card { stroke: ${fgAccent}; stroke-width: 2.2; }`,
    `.mm-kind-root .mm-card { fill: ${fgAccent}; stroke: transparent; }`,
    `.mm-kind-root .mm-node-title { fill: ${fgOnAccent}; font-size: 14px; font-weight: 700; }`,
    `.mm-kind-root .mm-node-sub { fill: ${rootSubFill}; font-size: 11px; }`,
    `.mm-kind-domain .mm-card { fill: ${bgSubtle}; stroke: ${borderStrong}; }`,
    `.mm-kind-domain .mm-node-title { fill: ${fgPrimary}; font-size: 12.5px; font-weight: 700; }`,
    `.mm-kind-flow .mm-card { fill: ${nodeCardBg}; }`,
    `.mm-flow-stripe { fill: ${fgAccent}; }`,
    `.mm-trigger-cron .mm-flow-stripe { fill: #7c3aed; }`,
    `.mm-trigger-event .mm-flow-stripe { fill: ${fgSuccess}; }`,
    `.mm-trigger-api .mm-flow-stripe { fill: #0284c7; }`,
    `.mm-trigger-webhook .mm-flow-stripe { fill: ${fgWarning}; }`,
    `.mm-kind-flow .mm-node-title { fill: ${fgPrimary}; font-size: 12.5px; font-weight: 600; }`,
    `.mm-kind-step .mm-card { fill: ${nodeCardBg}; }`,
    `.mm-step-stripe { fill: #0284c7; }`,
    `.mm-lane-fe .mm-step-stripe { fill: #2563eb; }`,
    `.mm-lane-api .mm-step-stripe { fill: #0891b2; }`,
    `.mm-lane-be .mm-step-stripe { fill: #7c3aed; }`,
    `.mm-lane-db .mm-step-stripe { fill: #059669; }`,
    `.mm-lane-async .mm-step-stripe { fill: #d97706; }`,
    `.mm-lane-error .mm-step-stripe, .mm-kind-step.is-error .mm-step-stripe { fill: ${fgDanger}; }`,
    `.mm-kind-step.is-error .mm-card { stroke: rgba(220, 38, 38, 0.5); }`,
    `.mm-kind-step .mm-node-title { fill: ${fgPrimary}; font-size: 12px; font-weight: 600; }`,
    `.mm-badge-bg { fill: ${bgSubtle}; stroke: ${borderSubtle}; stroke-width: 0.8; }`,
    `.mm-badge-text { fill: ${fgSecondary}; font-family: ${fontMono}; font-size: 9.5px; font-weight: 700; }`,
    `.mm-badge-formula .mm-badge-bg { fill: rgba(124, 58, 237, 0.12); stroke: rgba(124, 58, 237, 0.28); }`,
    `.mm-badge-formula .mm-badge-text { fill: #7c3aed; }`,
    `.mm-badge-data .mm-badge-bg { fill: rgba(5, 150, 105, 0.12); stroke: rgba(5, 150, 105, 0.28); }`,
    `.mm-badge-data .mm-badge-text { fill: ${fgSuccess}; }`,
    `.mm-badge-ui .mm-badge-bg { fill: rgba(37, 99, 235, 0.12); stroke: rgba(37, 99, 235, 0.28); }`,
    `.mm-badge-ui .mm-badge-text { fill: ${fgAccent}; }`,
    `.mm-badge-warn .mm-badge-bg { fill: rgba(217, 119, 6, 0.15); stroke: rgba(217, 119, 6, 0.35); }`,
    `.mm-badge-warn .mm-badge-text { fill: ${fgWarning}; }`,
    `.mm-badge-stale .mm-badge-bg { fill: rgba(245, 158, 11, 0.22); stroke: rgba(217, 119, 6, 0.6); }`,
    `.mm-badge-stale .mm-badge-text { fill: ${fgWarning}; }`,
    `.mm-badge-outline .mm-badge-bg { fill: rgba(37, 99, 235, 0.12); stroke: rgba(37, 99, 235, 0.38); }`,
    `.mm-badge-outline .mm-badge-text { fill: ${fgAccent}; }`,
    `.mm-node.is-outline .mm-card { stroke-dasharray: 5 3; stroke: ${outlineCardStroke}; }`,
    `.mm-kind-flow.is-outline .mm-flow-stripe { opacity: 0.45; }`,
    `.mm-domain-prog-track { fill: ${borderSubtle}; }`,
    `.mm-domain-prog-fill { fill: ${fgAccent}; }`,
    `.mm-domain-prog-fill.is-complete { fill: ${fgSuccess}; }`,
    `.mm-node.is-stale .mm-card { stroke: rgba(217, 119, 6, 0.65); stroke-width: 1.5; }`,
    `.mm-domain-stale-dot { fill: ${fgWarning}; stroke: ${bgChrome}; stroke-width: 1.4; }`,
    `.mm-step-seq-line { fill: none; stroke: ${seqLineStroke}; stroke-width: 1.4; stroke-dasharray: 3 2.5; }`,
    `.mm-step-seq-arrow { fill: none; stroke: ${seqArrowStroke}; stroke-width: 1.4; stroke-linecap: round; stroke-linejoin: round; }`,
    `.mm-step-seq-line.is-error, .mm-step-seq-arrow.is-error { stroke: rgba(220, 38, 38, 0.6); }`,
    `.mm-node-sub { fill: ${fgMuted}; font-size: 10.5px; font-family: ${fontMono}; }`,
    `.mm-toggle-bg { fill: ${bgChrome}; stroke: ${borderStrong}; stroke-width: 1.2; }`,
    `.mm-toggle-text { fill: ${fgSecondary}; font-size: 10.5px; font-weight: 700; }`,
    // 业务路线泳道图（SwimlaneCanvas）核心样式
    `.swimlane-bg { fill: ${isDark ? 'rgba(23, 32, 46, 0.6)' : 'rgba(248, 250, 252, 0.85)'}; stroke: ${borderSubtle}; stroke-width: 1; }`,
    `.swimlane-header-bg { fill: ${isDark ? 'rgba(30, 41, 59, 0.78)' : 'rgba(241, 245, 249, 0.92)'}; stroke: ${borderSubtle}; stroke-width: 1; }`,
    `.swimlane-title { fill: ${fgPrimary}; font-size: 13px; font-weight: 700; }`,
    `.swimlane-meta { fill: ${fgMuted}; font-size: 10.5px; font-weight: 500; }`,
    `.lane-kind-actor .swimlane-stripe { fill: #2563eb; }`,
    `.lane-kind-actor .swimlane-header-bg { fill: rgba(37, 99, 235, 0.08); }`,
    `.lane-kind-frontend .swimlane-stripe { fill: #0ea5e9; }`,
    `.lane-kind-frontend .swimlane-header-bg { fill: rgba(14, 165, 233, 0.08); }`,
    `.lane-kind-backend .swimlane-stripe { fill: #4f46e5; }`,
    `.lane-kind-backend .swimlane-header-bg { fill: rgba(79, 70, 229, 0.08); }`,
    `.lane-kind-async .swimlane-stripe { fill: #8b5cf6; }`,
    `.lane-kind-async .swimlane-header-bg { fill: rgba(139, 92, 246, 0.08); }`,
    `.lane-kind-external .swimlane-stripe { fill: #d97706; }`,
    `.lane-kind-external .swimlane-header-bg { fill: rgba(217, 119, 6, 0.08); }`,
    `.lane-kind-data .swimlane-stripe { fill: #10b981; }`,
    `.lane-kind-data .swimlane-header-bg { fill: rgba(16, 185, 129, 0.08); }`,
    `.swim-node.is-dimmed { opacity: 0.35; }`,
    `.swim-node-card { fill: ${nodeCardBg}; stroke: ${nodeCardStroke}; stroke-width: 1.3; }`,
    `.swim-node.is-selected .swim-node-card { stroke: ${fgAccent}; stroke-width: 2.2; }`,
    `.swim-node.is-stale-node .swim-node-card { stroke: ${fgWarning}; stroke-dasharray: 5 3; }`,
    `.swim-node.is-unconfirmed-node .swim-node-card { stroke: #d97706; stroke-dasharray: 4 3; }`,
    `.swim-node-stripe { fill: #3b82f6; }`,
    `.swim-node.node-kind-start .swim-node-stripe { fill: #10b981; }`,
    `.swim-node.node-kind-action .swim-node-stripe { fill: #2563eb; }`,
    `.swim-node.node-kind-decision .swim-node-stripe { fill: #f59e0b; }`,
    `.swim-node.node-kind-manual .swim-node-stripe { fill: #64748b; }`,
    `.swim-node.node-kind-async .swim-node-stripe { fill: #8b5cf6; }`,
    `.swim-node.node-kind-end .swim-node-stripe { fill: #0f766e; }`,
    `.swim-node.node-kind-error .swim-node-stripe { fill: #ef4444; }`,
    `.swim-node-badge.is-link .swim-node-badge-bg { fill: rgba(37, 99, 235, 0.12); }`,
    `.swim-node-badge.is-link .swim-node-badge-text { fill: ${fgAccent}; }`,
    `.swim-node-badge.is-code .swim-node-badge-bg { fill: rgba(14, 165, 233, 0.14); }`,
    `.swim-node-badge.is-code .swim-node-badge-text { fill: #0284c7; }`,
    `.swim-node-badge.is-manual .swim-node-badge-bg { fill: ${bgSubtle}; }`,
    `.swim-node-badge.is-manual .swim-node-badge-text { fill: ${fgSecondary}; }`,
    `.swim-node-badge.is-warn .swim-node-badge-bg { fill: ${bgWarning}; }`,
    `.swim-node-badge.is-warn .swim-node-badge-text { fill: ${fgWarning}; }`,
    `.swim-node-badge-text { font-size: 9.5px; font-weight: 700; }`,
    `.swim-node-state { fill: ${isDark ? '#5eead4' : '#0f766e'}; font-size: 10.8px; font-weight: 600; }`,
    `.swim-node-sub { fill: ${fgMuted}; font-size: 11px; }`,
    `.swim-edge-path { fill: none; stroke: ${edgeStroke}; stroke-width: 1.75; }`,
    `.swim-edge.is-active .swim-edge-path { stroke: ${edgeActive}; stroke-width: 2.4; }`,
    `.swim-edge.edge-kind-branch .swim-edge-path { stroke: #0ea5e9; }`,
    `.swim-edge.edge-kind-error .swim-edge-path { stroke: #ef4444; stroke-dasharray: 5 4; }`,
    `.swim-edge.edge-kind-async .swim-edge-path { stroke: #8b5cf6; stroke-dasharray: 3 3; }`,
  ].join('\n');
}

/** 查找 SVG 中的视口主容器 <g> */
function findViewportGroup(svg: SVGSVGElement): SVGGElement | null {
  return (
    svg.querySelector<SVGGElement>('.atlas-viewport, .mm-viewport, .swim-viewport') ??
    Array.from(svg.children).find((el): el is SVGGElement => el.tagName.toLowerCase() === 'g') ??
    null
  );
}

/** 计算画布内容真实包围盒：优先使用原 SVG 的 getBBox()，不可用时回退至世界宽高 */
function measureContentBounds(
  svgEl: SVGSVGElement,
  viewportGroup: SVGGElement | null,
  options: SerializeSvgOptions,
): { x: number; y: number; width: number; height: number } {
  const attrW = Number(svgEl.getAttribute('data-world-w'));
  const attrH = Number(svgEl.getAttribute('data-world-h'));
  const fallbackW = Math.max(
    1,
    options.fallbackWidth ?? (Number.isFinite(attrW) && attrW > 0 ? attrW : 800),
  );
  const fallbackH = Math.max(
    1,
    options.fallbackHeight ?? (Number.isFinite(attrH) && attrH > 0 ? attrH : 500),
  );

  if (viewportGroup && typeof viewportGroup.getBBox === 'function') {
    try {
      const box = viewportGroup.getBBox();
      if (
        Number.isFinite(box.x) &&
        Number.isFinite(box.y) &&
        Number.isFinite(box.width) &&
        Number.isFinite(box.height) &&
        box.width > 0 &&
        box.height > 0
      ) {
        return { x: box.x, y: box.y, width: box.width, height: box.height };
      }
    } catch {
      // 隐藏状态下 getBBox 可能抛出异常，走世界尺寸兜底
    }
  }

  return { x: 0, y: 0, width: fallbackW, height: fallbackH };
}

/**
 * 将当前画布 SVG 序列化为可独立打开的高清自包含 SVG 文本：
 * 1. 深度克隆节点并重置视口 <g> transform，摆脱当前浏览时的缩放偏移；
 * 2. 以真实内容包围盒 + 四周 24px 留白计算紧致 viewBox，并铺设主题底色矩形；
 * 3. 读取当前浅/深色主题计算变量并连同画布核心规则内联至 <defs><style>，保证浏览器、Figma、Notion、飞书一致还原配色。
 */
export function serializeStandaloneSvg(
  svgEl: SVGSVGElement,
  options: SerializeSvgOptions = {},
): SerializedSvgResult {
  const padding = Math.max(0, options.padding ?? 24);
  const sourceViewport = findViewportGroup(svgEl);
  const contentBox = measureContentBounds(svgEl, sourceViewport, options);

  const vbX = Math.floor(contentBox.x - padding);
  const vbY = Math.floor(contentBox.y - padding);
  const width = Math.max(1, Math.ceil(contentBox.width + padding * 2));
  const height = Math.max(1, Math.ceil(contentBox.height + padding * 2));

  const cloned = svgEl.cloneNode(true) as SVGSVGElement;
  cloned.classList.remove('is-dragging');
  cloned.removeAttribute('data-world-w');
  cloned.removeAttribute('data-world-h');
  cloned.style.removeProperty('width');
  cloned.style.removeProperty('height');
  if (!cloned.getAttribute('style')) cloned.removeAttribute('style');

  cloned.setAttribute('xmlns', SVG_NS);
  cloned.setAttribute('xmlns:xlink', XLINK_NS);
  cloned.setAttribute('viewBox', `${vbX} ${vbY} ${width} ${height}`);
  cloned.setAttribute('width', String(width));
  cloned.setAttribute('height', String(height));

  // 重置视口 <g> 变换为恒等矩阵
  const clonedViewport = findViewportGroup(cloned);
  if (clonedViewport) {
    clonedViewport.removeAttribute('transform');
  }

  const isDark = detectDarkTheme();
  const themeVars = collectActiveThemeVariables(isDark);
  const bgColor = themeVars['--bg-canvas'] || (isDark ? '#0d121a' : '#f5f7fb');

  // 将 <marker> 等 defs 元素属性中的 var(...) 替换为当前主题计算色，兼顾不支持 CSS 变量的导出宿主
  let defsEl = cloned.querySelector('defs');
  if (!defsEl) {
    defsEl = document.createElementNS(SVG_NS, 'defs');
    cloned.insertBefore(defsEl, cloned.firstChild);
  }
  defsEl.querySelectorAll('[fill], [stroke], [stop-color], [flood-color]').forEach((el) => {
    for (const attr of ['fill', 'stroke', 'stop-color', 'flood-color']) {
      const val = el.getAttribute(attr);
      if (val && val.includes('var(')) {
        const resolved = resolveCssVarValue(val, themeVars);
        if (resolved) el.setAttribute(attr, resolved);
      }
    }
  });

  // 内联当前主题 CSS 变量与画布 SVG 样式
  const styleEl = document.createElementNS(SVG_NS, 'style');
  styleEl.textContent = buildInlineSvgStyles(themeVars, isDark);
  defsEl.appendChild(styleEl);

  // 可选 <title> 元数据（置于根节点最前方）
  if (options.title?.trim()) {
    const titleEl = document.createElementNS(SVG_NS, 'title');
    titleEl.textContent = options.title.trim();
    cloned.insertBefore(titleEl, cloned.firstChild);
  }

  // 在 <defs> 之后、视口 <g> 之前插入背景底色矩形，确保不遮挡任何图层
  const bgRect = document.createElementNS(SVG_NS, 'rect');
  bgRect.setAttribute('x', String(vbX));
  bgRect.setAttribute('y', String(vbY));
  bgRect.setAttribute('width', String(width));
  bgRect.setAttribute('height', String(height));
  bgRect.setAttribute('fill', bgColor);
  bgRect.setAttribute('class', 'export-canvas-bg');
  if (clonedViewport && clonedViewport.parentNode === cloned) {
    cloned.insertBefore(bgRect, clonedViewport);
  } else {
    cloned.insertBefore(bgRect, defsEl.nextSibling);
  }

  let svgText = new XMLSerializer().serializeToString(cloned);
  if (!/\bxmlns=/.test(svgText.slice(0, 200))) {
    svgText = svgText.replace('<svg', `<svg xmlns="${SVG_NS}"`);
  }

  return { svgText, width, height };
}

/** 将 UTF-8 字符串安全编码为 Base64，兼容含中文标签的 SVG Data URL */
function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/** 异步加载图像 URL，带超时保护防止受限宿主静默挂起 */
function loadImageFromSrc(src: string, timeoutMs = 5000): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    if (typeof Image === 'undefined') {
      resolve(null);
      return;
    }
    const img = new Image();
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      img.onload = null;
      img.onerror = null;
      resolve(null);
    }, timeoutMs);

    img.onload = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(null);
    };
    img.src = src;
  });
}

/**
 * 使用离屏 <canvas> 将独立 SVG 栅格化为高清 PNG Data URL（默认 2x 倍率）：
 * - 优先走 Blob URL，失败时降级到 UTF-8 Base64 Data URL；
 * - 若因严苛 CSP 拦截或画布 taint 导致无法读取像素，安全返回 null 绝不抛错，便于 UI 优雅提示降级保存 SVG。
 */
export async function svgToPngBase64(
  svgText: string,
  width: number,
  height: number,
  scale = 2,
): Promise<string | null> {
  try {
    if (
      typeof document === 'undefined' ||
      !svgText ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0 ||
      !Number.isFinite(scale) ||
      scale <= 0
    ) {
      return null;
    }

    // 限制离屏画布最大尺寸与总像素，避免超大型导图触发浏览器内存限制
    const maxDim = 16000;
    const maxArea = 128_000_000;
    let effectiveScale = scale;
    if (width * effectiveScale > maxDim) effectiveScale = maxDim / width;
    if (height * effectiveScale > maxDim) effectiveScale = maxDim / height;
    if (width * height * effectiveScale * effectiveScale > maxArea) {
      effectiveScale = Math.sqrt(maxArea / (width * height));
    }

    const targetW = Math.max(1, Math.round(width * effectiveScale));
    const targetH = Math.max(1, Math.round(height * effectiveScale));

    let loadedImg: HTMLImageElement | null = null;

    // 1. 优先尝试 Blob URL 加载 SVG
    if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && URL.createObjectURL) {
      let blobUrl = '';
      try {
        const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
        blobUrl = URL.createObjectURL(blob);
        loadedImg = await loadImageFromSrc(blobUrl);
      } catch {
        loadedImg = null;
      } finally {
        if (blobUrl) {
          try {
            URL.revokeObjectURL(blobUrl);
          } catch {
            // 忽略释放失败
          }
        }
      }
    }

    // 2. Blob 被拦截或加载失败时，降级采用 Base64 Data URL
    if (!loadedImg) {
      try {
        const dataUrl = `data:image/svg+xml;base64,${utf8ToBase64(svgText)}`;
        loadedImg = await loadImageFromSrc(dataUrl);
      } catch {
        loadedImg = null;
      }
    }

    if (!loadedImg) return null;

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.drawImage(loadedImg, 0, 0, targetW, targetH);
    const pngDataUrl = canvas.toDataURL('image/png');
    if (!pngDataUrl || !pngDataUrl.startsWith('data:image/png;base64,')) {
      return null;
    }
    return pngDataUrl;
  } catch {
    return null;
  }
}
