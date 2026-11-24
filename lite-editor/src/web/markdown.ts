import DOMPurify from 'dompurify';
import { marked } from 'marked';

/** 允许的 GFM Markdown 安全标签与属性白名单（原生 Sanitizer API 与 DOMPurify 共用） */
const ALLOWED_ELEMENTS = [
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'br', 'hr', 'blockquote',
  'ul', 'ol', 'li',
  'pre', 'code', 'strong', 'em', 'del', 's', 'sup', 'sub',
  'a', 'img',
  'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'input', 'span', 'div',
];

const ALLOWED_ATTRIBUTES = [
  'href', 'title', 'alt', 'src', 'type', 'checked', 'disabled', 'class', 'align',
];

/**
 * 遵循 sanitize-untrusted-html 规范：
 * 优先探测原生 Element.prototype.setHTML()，不支持时再降级为静态打包的 DOMPurify，
 * 并统一关闭 aria-/data- 与被移除标签内容保留，保证行为一致且满足严苛 CSP。
 */
function safeSetHTML(el: HTMLElement, html: string): void {
  const maybeNative = el as HTMLElement & {
    setHTML?: (input: string, options?: { sanitizer?: unknown }) => void;
  };

  if ('setHTML' in Element.prototype && typeof maybeNative.setHTML === 'function') {
    maybeNative.setHTML(html, {
      sanitizer: {
        elements: ALLOWED_ELEMENTS,
        attributes: ALLOWED_ATTRIBUTES,
      },
    });
    return;
  }

  el.innerHTML = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [...ALLOWED_ELEMENTS, '#text'],
    ALLOWED_ATTR: ALLOWED_ATTRIBUTES,
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
    KEEP_CONTENT: false,
  });
}

/** 在源码中按顺序切换第 N 个 GFM 任务列表项的勾选状态（跳过代码块内部） */
export function toggleNthTaskInSource(source: string, taskIndex: number, checked: boolean): string | null {
  const lines = source.split('\n');
  let inFence = false;
  let fenceChar = '';
  let currentTask = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = /^\s*(```+|~~~+)/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }

    if (inFence) continue;

    const taskMatch = /^(\s*(?:[-*+]|\d+\.)\s+\[)([ xX])(\]\s+.*)$/.exec(line);
    if (taskMatch) {
      if (currentTask === taskIndex) {
        lines[i] = `${taskMatch[1]}${checked ? 'x' : ' '}${taskMatch[3]}`;
        return lines.join('\n');
      }
      currentTask += 1;
    }
  }

  return null;
}

/** 渲染 Markdown 为受清洗的预览 DOM，并绑定任务列表勾选与外部链接拦截 */
export function renderMarkdownPreview(
  container: HTMLElement,
  source: string,
  handlers: {
    onToggleTask: (taskIndex: number, checked: boolean) => void;
    onOpenLink: (url: string) => void;
  },
): void {
  const rawHtml = marked.parse(source, {
    gfm: true,
    breaks: false,
    async: false,
  }) as string;

  safeSetHTML(container, rawHtml);

  // 为所有任务列表复选框开启交互并按顺序索引回写源码（不依赖 data-* 属性）
  const checkboxes = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  checkboxes.forEach((checkbox, idx) => {
    checkbox.disabled = false;
    checkbox.addEventListener('change', () => {
      handlers.onToggleTask(idx, checkbox.checked);
    });
  });

  // 拦截链接点击，仅放行 http/https 外链交由宿主安全打开
  const links = container.querySelectorAll<HTMLAnchorElement>('a[href]');
  links.forEach((anchor) => {
    const href = anchor.getAttribute('href') || '';
    if (!/^https?:\/\//i.test(href)) {
      anchor.removeAttribute('href');
      return;
    }
    anchor.addEventListener('click', (e) => {
      e.preventDefault();
      handlers.onOpenLink(href);
    });
  });
}
