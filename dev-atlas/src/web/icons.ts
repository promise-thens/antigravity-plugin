/**
 * 轻量内联 SVG 图标工具（零外部字体/图片依赖，满足严格 CSP 与双主题自适应）。
 * 采用 DOM API 创建元素，避免拼接字符串注入。
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

type SvgShape =
  | { tag: 'path'; attrs: Record<string, string> }
  | { tag: 'rect'; attrs: Record<string, string> }
  | { tag: 'circle'; attrs: Record<string, string> }
  | { tag: 'polyline'; attrs: Record<string, string> }
  | { tag: 'line'; attrs: Record<string, string> };

function makeSvg(
  shapes: SvgShape[],
  options: { viewBox?: string; className?: string; color?: string } = {},
): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', options.viewBox ?? '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', options.className ?? 'ui-icon');
  if (options.color) {
    svg.style.color = options.color;
  }
  for (const item of shapes) {
    const node = document.createElementNS(SVG_NS, item.tag);
    for (const [k, v] of Object.entries(item.attrs)) {
      node.setAttribute(k, v);
    }
    svg.appendChild(node);
  }
  return svg;
}

function strokeShapes(paths: string[]): SvgShape[] {
  return paths.map((d) => ({
    tag: 'path',
    attrs: {
      d,
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    },
  }));
}

export function createChevronIcon(expanded: boolean): SVGSVGElement {
  return makeSvg(
    strokeShapes([expanded ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4']),
    { className: 'ui-icon ui-icon-xs' },
  );
}

export function createFolderIcon(expanded: boolean): SVGSVGElement {
  if (expanded) {
    return makeSvg(
      [
        {
          tag: 'path',
          attrs: {
            d: 'M1.5 4.2A1.2 1.2 0 0 1 2.7 3h3l1.3 1.5h5.8A1.2 1.2 0 0 1 14 5.7v1H3.2a1 1 0 0 0-.96.73L1.5 10.2V4.2Z',
            fill: 'currentColor',
            opacity: '0.24',
          },
        },
        {
          tag: 'path',
          attrs: {
            d: 'M1.5 4.2A1.2 1.2 0 0 1 2.7 3h3l1.3 1.5h5.8a1.2 1.2 0 0 1 1.2 1.2v.8M2.2 13h10.4a1 1 0 0 0 .97-.76l1.03-4.2A1 1 0 0 0 13.63 6.8H3.47a1 1 0 0 0-.97.76L1.5 11.8A1 1 0 0 0 2.2 13Z',
            stroke: 'currentColor',
            'stroke-width': '1.35',
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
          },
        },
      ],
      { className: 'ui-icon folder-icon' },
    );
  }
  return makeSvg(
    [
      {
        tag: 'path',
        attrs: {
          d: 'M1.5 4.2A1.2 1.2 0 0 1 2.7 3h3l1.3 1.5h6.3a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H2.7a1.2 1.2 0 0 1-1.2-1.2V4.2Z',
          fill: 'currentColor',
          opacity: '0.2',
          stroke: 'currentColor',
          'stroke-width': '1.35',
          'stroke-linejoin': 'round',
        },
      },
    ],
    { className: 'ui-icon folder-icon' },
  );
}

/** 按文件名后缀返回色彩可辨识的精致文件图标 */
export function createFileIcon(name: string): SVGSVGElement {
  const lower = name.toLowerCase();
  const dotIdx = lower.lastIndexOf('.');
  const ext = dotIdx >= 0 ? lower.slice(dotIdx) : '';

  let accent = 'var(--fg-secondary)';
  let inner: SvgShape[] = [];

  if (ext === '.vue') {
    accent = '#10b981';
    inner = strokeShapes(['M3.5 4.5L8 12.2l4.5-7.7', 'M5.7 4.5L8 8.4l2.3-3.9']);
    return makeSvg(inner, { className: 'ui-icon', color: accent });
  }
  if (ext === '.md' || ext === '.markdown' || ext === '.mdx') {
    accent = '#0ea5e9';
    inner = [
      { tag: 'rect', attrs: { x: '1.5', y: '3', width: '13', height: '10', rx: '2', stroke: 'currentColor', 'stroke-width': '1.35' } },
      ...strokeShapes(['M4 10.2V5.8L6 8.3 8 5.8v4.4', 'M11 6v4.2m0 0-1.4-1.4M11 10.2l1.4-1.4']),
    ];
    return makeSvg(inner, { className: 'ui-icon', color: accent });
  }
  if (ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts') {
    accent = '#3b82f6';
  } else if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') {
    accent = '#f59e0b';
  } else if (ext === '.json' || ext === '.jsonc' || ext === '.json5' || lower === '.babelrc' || lower === '.eslintrc' || lower === '.prettierrc') {
    accent = '#eab308';
    inner = strokeShapes(['M5.8 3.2c-1 0-1.3.5-1.3 1.4v1.9c0 .7-.4 1.2-1 1.5.6.3 1 .8 1 1.5v1.9c0 .9.3 1.4 1.3 1.4', 'M10.2 3.2c1 0 1.3.5 1.3 1.4v1.9c0 .7.4 1.2 1 1.5-.6.3-1 .8-1 1.5v1.9c0 .9-.3 1.4-1.3 1.4']);
    return makeSvg(inner, { className: 'ui-icon', color: accent });
  } else if (ext === '.css' || ext === '.scss' || ext === '.sass' || ext === '.less' || ext === '.styl') {
    accent = '#ec4899';
  } else if (ext === '.html' || ext === '.htm' || ext === '.xml' || ext === '.svg' || ext === '.svelte') {
    accent = '#f97316';
    inner = strokeShapes(['M5.5 5L2.5 8l3 3', 'M10.5 5l3 3-3 3', 'M9 3.8L7 12.2']);
    return makeSvg(inner, { className: 'ui-icon', color: accent });
  } else if (ext === '.py') {
    accent = '#2563eb';
  } else if (ext === '.go') {
    accent = '#06b6d4';
  } else if (ext === '.rs') {
    accent = '#ea580c';
  } else if (ext === '.java' || ext === '.kt' || ext === '.scala' || ext === '.php') {
    accent = '#ef4444';
  } else if (ext === '.c' || ext === '.cpp' || ext === '.h' || ext === '.hpp' || ext === '.cs' || ext === '.sql') {
    accent = '#6366f1';
  } else if (
    ext === '.sh' ||
    ext === '.bash' ||
    ext === '.zsh' ||
    ext === '.yml' ||
    ext === '.yaml' ||
    ext === '.toml' ||
    ext === '.ini' ||
    lower.startsWith('.env') ||
    lower === '.gitignore' ||
    lower === 'dockerfile'
  ) {
    accent = '#10b981';
  } else if (
    ext === '.png' ||
    ext === '.jpg' ||
    ext === '.jpeg' ||
    ext === '.webp' ||
    ext === '.gif' ||
    ext === '.ico'
  ) {
    accent = '#8b5cf6';
  }

  return makeSvg(
    [
      {
        tag: 'path',
        attrs: {
          d: 'M3.5 2.2h6l3 3v8.6a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z',
          stroke: 'currentColor',
          'stroke-width': '1.35',
          'stroke-linejoin': 'round',
        },
      },
      {
        tag: 'path',
        attrs: {
          d: 'M9.5 2.2v3h3',
          stroke: 'currentColor',
          'stroke-width': '1.35',
          'stroke-linejoin': 'round',
        },
      },
      {
        tag: 'path',
        attrs: {
          d: 'M5.5 8.5h5M5.5 11h3.5',
          stroke: 'currentColor',
          'stroke-width': '1.3',
          'stroke-linecap': 'round',
          opacity: '0.75',
        },
      },
    ],
    { className: 'ui-icon', color: accent },
  );
}

export function createActionIcon(kind: 'addFile' | 'addDir' | 'rename' | 'delete' | 'eye' | 'eyeOff'): SVGSVGElement {
  switch (kind) {
    case 'addFile':
      return makeSvg(strokeShapes(['M9 2.2H4a1 1 0 0 0-1 1v9.6a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V6.2L9 2.2Z', 'M8 7.5v4', 'M6 9.5h4']), {
        className: 'ui-icon ui-icon-xs',
      });
    case 'addDir':
      return makeSvg(strokeShapes(['M2 4.5A1.2 1.2 0 0 1 3.2 3.3h2.6l1.2 1.3h5.8A1.2 1.2 0 0 1 14 5.8v6a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8V4.5Z', 'M8 7v3.4', 'M6.3 8.7h3.4']), {
        className: 'ui-icon ui-icon-xs',
      });
    case 'rename':
      return makeSvg(strokeShapes(['M10.8 2.7l2.5 2.5L5.8 12.7H3.3v-2.5l7.5-7.5Z', 'M9.3 4.2l2.5 2.5']), {
        className: 'ui-icon ui-icon-xs',
      });
    case 'delete':
      return makeSvg(strokeShapes(['M3 4.5h10', 'M6 4.5V3h4v1.5', 'M4.5 4.5l.6 8.2a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.2']), {
        className: 'ui-icon ui-icon-xs',
      });
    case 'eye':
      return makeSvg([
        ...strokeShapes(['M1.5 8s2.4-4 6.5-4 6.5 4 6.5 4-2.4 4-6.5 4-6.5-4-6.5-4Z']),
        { tag: 'circle', attrs: { cx: '8', cy: '8', r: '1.7', stroke: 'currentColor', 'stroke-width': '1.4' } },
      ]);
    case 'eyeOff':
      return makeSvg(strokeShapes(['M2.5 2.5l11 11', 'M6.6 4.2A6.5 6.5 0 0 1 14.5 8a9.8 9.8 0 0 1-2.1 2.5', 'M9.9 11.6A6.5 6.5 0 0 1 1.5 8a9.8 9.8 0 0 1 2.7-2.9']));
  }
}
