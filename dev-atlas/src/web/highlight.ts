import type { CodeSnippetResult } from '../shared/protocol.js';

const KEYWORDS = new Set([
  'import',
  'from',
  'export',
  'default',
  'const',
  'let',
  'var',
  'function',
  'async',
  'await',
  'return',
  'if',
  'else',
  'for',
  'while',
  'switch',
  'case',
  'break',
  'continue',
  'try',
  'catch',
  'finally',
  'throw',
  'new',
  'class',
  'extends',
  'implements',
  'interface',
  'type',
  'true',
  'false',
  'null',
  'undefined',
  'this',
  'super',
  'def',
  'elif',
  'None',
  'True',
  'False',
  'pub',
  'fn',
  'struct',
  'impl',
  'func',
  'package',
]);

/** 剥离源码行组的公共前导缩进，保证深层嵌套的方法（如 Vue methods）也能贴左完整阅读 */
export function dedentLines(rawContent: string): string[] {
  const expanded = rawContent.split(/\r?\n/).map((line) => line.replace(/\t/g, '  '));
  let minIndent = Infinity;
  for (const line of expanded) {
    if (!line.trim()) continue;
    const match = line.match(/^ */);
    const indent = match ? match[0].length : 0;
    if (indent < minIndent) minIndent = indent;
  }
  const strip = Number.isFinite(minIndent) ? minIndent : 0;
  return expanded.map((line) => (line.length >= strip ? line.slice(strip) : line));
}

const MAX_HIGHLIGHT_LINES = 500;
const MAX_HIGHLIGHT_BYTES = 30 * 1024;

/** 对单行代码执行轻量安全词法切分，纯 DOM 构建节点（无 innerHTML 注入风险） */
function appendHighlightedLine(target: ParentNode, lineText: string, spaceWhenEmpty = true): void {
  if (!lineText) {
    if (spaceWhenEmpty) {
      target.appendChild(document.createTextNode(' '));
    }
    return;
  }

  const tokenRe =
    /(\/\/.*$|\/\*.*?\*\/|#[^!].*$|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][\w$]*\b(?=\s*\()|\b[A-Za-z_$][\w$]*\b)/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(lineText)) !== null) {
    if (match.index > lastIndex) {
      target.appendChild(document.createTextNode(lineText.slice(lastIndex, match.index)));
    }
    const token = match[0];
    let cls = '';
    if (token.startsWith('//') || token.startsWith('/*') || token.startsWith('#')) {
      cls = 'tok-comment';
    } else if (token.startsWith("'") || token.startsWith('"') || token.startsWith('`')) {
      cls = 'tok-string';
    } else if (/^\d/.test(token)) {
      cls = 'tok-number';
    } else if (KEYWORDS.has(token)) {
      cls = 'tok-keyword';
    } else if (lineText.slice(match.index + token.length).match(/^\s*\(/)) {
      cls = 'tok-fn';
    }

    if (cls) {
      const span = document.createElement('span');
      span.className = cls;
      span.textContent = token;
      target.appendChild(span);
    } else {
      target.appendChild(document.createTextNode(token));
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < lineText.length) {
    target.appendChild(document.createTextNode(lineText.slice(lastIndex)));
  }
}

/** 在右侧源码抽屉中渲染带行号、公共缩进剥离、语法着色与目标行醒目高亮的源码视图 */
export function renderHighlightedSnippet(
  container: HTMLElement,
  snippet: CodeSnippetResult,
  options: { scrollIntoView?: boolean; methodRange?: { startLine: number; endLine: number } } = {},
): void {
  container.textContent = '';
  const lines = dedentLines(snippet.content);
  const frag = document.createDocumentFragment();
  let highlightedEl: HTMLElement | null = null;

  lines.forEach((line, idx) => {
    const lineNo = snippet.startLine + idx;
    const isTarget = lineNo === snippet.highlightLine;
    const row = document.createElement('div');
    row.className = `code-line${isTarget ? ' is-highlight-line' : ''}`;
    // 方法范围用浅色衬底，具体调用行保留更醒目的定位色和左侧标记。
    const range = options.methodRange;
    if (range && lineNo >= range.startLine && lineNo <= range.endLine) row.classList.add('is-method-line');

    const gutter = document.createElement('span');
    gutter.className = 'code-gutter';
    gutter.textContent = String(lineNo);

    const code = document.createElement('span');
    code.className = 'code-text';
    appendHighlightedLine(code, line);

    row.append(gutter, code);
    frag.appendChild(row);
    if (isTarget) highlightedEl = row;
  });

  container.appendChild(frag);
  if (highlightedEl && options.scrollIntoView !== false) {
    requestAnimationFrame(() => {
      // 只滚动源码框，避免跨 iframe 的 scrollIntoView 连带移动整个工作台。
      if (!highlightedEl || !container.contains(highlightedEl)) return;
      const offset = highlightedEl.getBoundingClientRect().top - container.getBoundingClientRect().top;
      container.scrollTop += offset - (container.clientHeight - highlightedEl.offsetHeight) / 2;
    });
  }
}

/** 在“调用栈步骤卡片”中渲染 2~3 行紧凑型高亮源码预览块 */
export function renderInlinePreview(container: HTMLElement, lines: string[]): void {
  container.textContent = '';
  const frag = document.createDocumentFragment();
  for (const line of lines) {
    const row = document.createElement('div');
    row.className = 'stack-preview-line';
    appendHighlightedLine(row, line || ' ');
    frag.appendChild(row);
  }
  container.appendChild(frag);
}

/**
 * 为 Markdown 预览等独立代码块执行安全纯 DOM 语法上色：
 * 复用现有词法器按行构造 .tok-* span（天然适配浅/深色 --hl-* 变量），
 * 遇到 > 500 行或 > 30KB 的超大代码块时自动跳过高亮以防界面卡顿。
 */
export function highlightCodeElement(preOrCodeEl: HTMLElement, text: string): void {
  const target =
    preOrCodeEl.tagName === 'PRE'
      ? (preOrCodeEl.querySelector<HTMLElement>(':scope > code') ?? preOrCodeEl)
      : preOrCodeEl;
  const normalized = text.replace(/\r\n/g, '\n').replace(/\n$/, '');
  target.textContent = '';

  if (!normalized) return;

  if (normalized.length > MAX_HIGHLIGHT_BYTES) {
    target.textContent = normalized;
    return;
  }

  const lines = normalized.split('\n');
  if (lines.length > MAX_HIGHLIGHT_LINES) {
    target.textContent = normalized;
    return;
  }

  const frag = document.createDocumentFragment();
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) {
      frag.appendChild(document.createTextNode('\n'));
    }
    if (lines[i].length > 0) {
      appendHighlightedLine(frag, lines[i], false);
    }
  }
  target.appendChild(frag);
}
