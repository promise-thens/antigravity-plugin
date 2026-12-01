import DOMPurify from 'dompurify';
import GithubSlugger from 'github-slugger';
import { marked } from 'marked';
import { highlightCodeElement } from './highlight.js';
import { renderMermaidLite } from './mermaid-lite.js';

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
    onProjectLink: (href: string) => void;
  },
): void {
  const rawHtml = marked.parse(source, {
    gfm: true,
    breaks: false,
    async: false,
  }) as string;

  safeSetHTML(container, rawHtml);

  // 安全清洗完成后，遍历全部 pre > code 执行纯 DOM 代码上色与轻量 Mermaid 图表渲染（100% 零 XSS）
  for (const codeEl of Array.from(container.querySelectorAll<HTMLElement>('pre > code'))) {
    const preEl = codeEl.parentElement;
    if (!preEl) continue;
    const rawCode = codeEl.textContent ?? '';
    const langClass = Array.from(codeEl.classList).find((c) => /^language-/i.test(c));
    const langName = langClass ? langClass.slice('language-'.length) : '';

    if (/^mermaid$/i.test(langName)) {
      const mermaidRes = renderMermaidLite(rawCode);
      if (mermaidRes.supported) {
        const card = document.createElement('div');
        card.className = 'md-mermaid-card';

        const header = document.createElement('div');
        header.className = 'md-mermaid-header';

        const badge = document.createElement('span');
        badge.className = 'md-mermaid-badge';
        badge.textContent = `Mermaid · ${mermaidRes.diagramType}`;

        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'md-mermaid-toggle btn-xs';
        toggleBtn.setAttribute('aria-pressed', 'false');
        toggleBtn.textContent = '查看源码';

        header.append(badge, toggleBtn);

        const viewport = document.createElement('div');
        viewport.className = 'md-mermaid-viewport';
        viewport.appendChild(mermaidRes.svg);

        preEl.classList.add('md-code-block', 'md-mermaid-source');
        preEl.hidden = true;
        highlightCodeElement(codeEl, rawCode);

        let showSource = false;
        toggleBtn.addEventListener('click', () => {
          showSource = !showSource;
          viewport.hidden = showSource;
          preEl.hidden = !showSource;
          toggleBtn.setAttribute('aria-pressed', String(showSource));
          toggleBtn.textContent = showSource ? '查看图表' : '查看源码';
        });

        preEl.replaceWith(card);
        card.append(header, viewport, preEl);
      } else {
        // 不支持或解析失败的 Mermaid 语法回退为带标识的高亮源码块
        const fallback = document.createElement('div');
        fallback.className = 'md-mermaid-fallback';

        const header = document.createElement('div');
        header.className = 'md-mermaid-header';

        const badge = document.createElement('span');
        badge.className = 'md-mermaid-badge';
        badge.textContent = `Mermaid · ${mermaidRes.diagramType || 'diagram'}（源码回退）`;
        header.appendChild(badge);

        preEl.classList.add('md-code-block');
        if (langName) preEl.dataset.lang = langName;
        highlightCodeElement(codeEl, rawCode);

        preEl.replaceWith(fallback);
        fallback.append(header, preEl);
      }
      continue;
    }

    preEl.classList.add('md-code-block');
    if (langName) preEl.dataset.lang = langName;
    highlightCodeElement(codeEl, rawCode);
  }

  // 为所有任务列表复选框开启交互并按顺序索引回写源码（不依赖 data-* 属性）
  const checkboxes = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  checkboxes.forEach((checkbox, idx) => {
    checkbox.disabled = false;
    checkbox.addEventListener('change', () => {
      handlers.onToggleTask(idx, checkbox.checked);
    });
  });

  // 清洗后生成稳定的标题锚点，重复标题使用 GitHub 风格的序号。
  const slugger = new GithubSlugger();
  for (const heading of container.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')) {
    heading.dataset.anchor = slugger.slug(heading.textContent ?? '');
  }
  for (const anchor of container.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    const href = (anchor.getAttribute('href') || '').trim();
    const external = /^https?:\/\//i.test(href);
    if (!external && (!href || /^(?:[a-z][a-z\d+.-]*:|[\\/])/i.test(href))) {
      anchor.removeAttribute('href');
      continue;
    }
    anchor.addEventListener('click', event => {
      event.preventDefault();
      if (external) handlers.onOpenLink(href);
      else handlers.onProjectLink(href);
    });
  }
}

/** 以当前文档所在目录为起点解析链接，只允许项目内相对路径和标题锚点。 */
export function resolveDocumentLink(current: string, href: string): { path: string; anchor: string } {
  const hash = href.indexOf('#');
  const rawPath = (hash < 0 ? href : href.slice(0, hash)).split('?')[0];
  const anchor = hash < 0 ? '' : decodeURIComponent(href.slice(hash + 1));
  if (!rawPath) return { path: current, anchor };
  const path = decodeURIComponent(rawPath);
  if (/^(?:[a-z][a-z\d+.-]*:|\/)/i.test(path) || /[\\\u0000-\u001f]/.test(path)) {
    throw new Error('仅支持项目内的相对路径');
  }
  const parts = current.split('/').slice(0, -1);
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) throw new Error('链接指向了项目目录之外');
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return { path: parts.join('/'), anchor };
}
