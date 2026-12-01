import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { cpp } from '@codemirror/lang-cpp';
import { css } from '@codemirror/lang-css';
import { go } from '@codemirror/lang-go';
import { html } from '@codemirror/lang-html';
import { java } from '@codemirror/lang-java';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { less } from '@codemirror/lang-less';
import { markdown } from '@codemirror/lang-markdown';
import { php } from '@codemirror/lang-php';
import { python } from '@codemirror/lang-python';
import { rust } from '@codemirror/lang-rust';
import { sass } from '@codemirror/lang-sass';
import { sql } from '@codemirror/lang-sql';
import { vue } from '@codemirror/lang-vue';
import { xml } from '@codemirror/lang-xml';
import { yaml } from '@codemirror/lang-yaml';
import {
  HighlightStyle,
  type Language,
  StreamLanguage,
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
// 仅保留高频运维与配置 legacy mode（Diff/Docker/Properties/Shell/TOML），剔除冷门语言包以压缩单文件产物体积
import { diff } from '@codemirror/legacy-modes/mode/diff';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { tags } from '@lezer/highlight';

/** 选中片段详情，供「附给当前对话」使用 */
export interface SelectionInfo {
  hasSelection: boolean;
  text: string;
  startLine: number;
  endLine: number;
}

/** 选区在视口中的锚点矩形，供浮动操作胶囊定位 */
export interface SelectionRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  anchorX: number;
}

/** 全面覆盖 @lezer/highlight 语义标签的高对比度语法高亮配色（通过 CSS 变量自动切换浅/深色） */
const adaptiveHighlight = HighlightStyle.define([
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.moduleKeyword,
      tags.definitionKeyword,
      tags.operatorKeyword,
      tags.modifier,
    ],
    color: 'var(--hl-keyword)',
    fontWeight: '600',
  },
  { tag: [tags.self], color: 'var(--hl-keyword)', fontStyle: 'italic' },
  {
    tag: [
      tags.operator,
      tags.derefOperator,
      tags.arithmeticOperator,
      tags.logicOperator,
      tags.bitwiseOperator,
      tags.compareOperator,
      tags.updateOperator,
      tags.definitionOperator,
      tags.typeOperator,
      tags.controlOperator,
    ],
    color: 'var(--hl-operator)',
  },
  {
    tag: [
      tags.string,
      tags.docString,
      tags.character,
      tags.special(tags.string),
      tags.attributeValue,
    ],
    color: 'var(--hl-string)',
  },
  { tag: [tags.regexp, tags.escape], color: 'var(--hl-regexp)' },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
    color: 'var(--hl-comment)',
    fontStyle: 'italic',
  },
  {
    tag: [tags.number, tags.integer, tags.float, tags.bool, tags.null, tags.atom, tags.unit, tags.color],
    color: 'var(--hl-number)',
  },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.function(tags.definition(tags.variableName)),
      tags.macroName,
    ],
    color: 'var(--hl-func)',
  },
  {
    tag: [tags.typeName, tags.className, tags.namespace, tags.definition(tags.typeName)],
    color: 'var(--hl-type)',
  },
  {
    tag: [tags.definition(tags.variableName), tags.constant(tags.variableName)],
    color: 'var(--hl-def)',
  },
  { tag: [tags.variableName, tags.standard(tags.variableName), tags.labelName], color: 'var(--hl-var)' },
  { tag: [tags.propertyName, tags.definition(tags.propertyName)], color: 'var(--hl-prop)' },
  { tag: [tags.tagName], color: 'var(--hl-tag)' },
  { tag: [tags.attributeName], color: 'var(--hl-attr)' },
  { tag: [tags.angleBracket, tags.bracket, tags.brace, tags.squareBracket, tags.paren], color: 'var(--hl-bracket)' },
  { tag: [tags.punctuation, tags.separator], color: 'var(--hl-punct)' },
  { tag: [tags.meta, tags.documentMeta, tags.processingInstruction, tags.annotation], color: 'var(--hl-meta)' },
  {
    tag: [
      tags.heading,
      tags.heading1,
      tags.heading2,
      tags.heading3,
      tags.heading4,
      tags.heading5,
      tags.heading6,
    ],
    color: 'var(--hl-heading)',
    fontWeight: '700',
  },
  { tag: [tags.link, tags.url], color: 'var(--hl-link)', textDecoration: 'underline' },
  { tag: [tags.quote], color: 'var(--hl-comment)', fontStyle: 'italic' },
  { tag: [tags.monospace], color: 'var(--hl-func)' },
  { tag: [tags.list, tags.contentSeparator], color: 'var(--hl-operator)' },
  { tag: [tags.strong], fontWeight: '700' },
  { tag: [tags.emphasis], fontStyle: 'italic' },
  { tag: [tags.strikethrough], textDecoration: 'line-through' },
  { tag: [tags.inserted], color: 'var(--fg-success)' },
  { tag: [tags.deleted], color: 'var(--fg-danger)' },
  { tag: [tags.changed], color: 'var(--fg-warning)' },
  { tag: [tags.invalid], color: 'var(--fg-danger)', textDecoration: 'underline wavy' },
]);

/** 统一适配宿主浅/深色主题的 CodeMirror 基础 UI 样式 */
const editorUiTheme = EditorView.theme({
  '&': {
    backgroundColor: 'var(--bg-editor)',
    color: 'var(--fg-primary)',
    height: '100%',
    fontSize: '13px',
  },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono)',
    lineHeight: '1.65',
  },
  '.cm-content': {
    padding: '10px 0 24px',
    caretColor: 'var(--fg-accent)',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--fg-accent)',
    borderLeftWidth: '2px',
  },
  // 使用与 CodeMirror 内置 &light.cm-focused 同等级别的选择器权重，确保暗色下选区背景不会退回浅紫灰 #d7d4f0
  '& > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': {
    backgroundColor: 'var(--editor-selection-unfocused)',
  },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'var(--editor-selection)',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--bg-editor)',
    color: 'var(--fg-tertiary)',
    borderRight: '1px solid var(--bd-subtle)',
    paddingRight: '4px',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    padding: '0 8px 0 12px',
    minWidth: '38px',
    fontSize: '11.5px',
  },
  '&.cm-editor .cm-activeLine': {
    backgroundColor: 'var(--editor-active-line)',
  },
  '&.cm-editor .cm-activeLineGutter': {
    backgroundColor: 'transparent',
    color: 'var(--fg-primary)',
    fontWeight: '600',
  },
  '.cm-matchingBracket': {
    backgroundColor: 'var(--editor-match)',
    outline: '1px solid var(--bd-primary)',
    borderRadius: '2px',
  },
  '.cm-selectionMatch': {
    backgroundColor: 'var(--editor-match)',
  },
  '.cm-panels': {
    backgroundColor: 'var(--bg-chrome)',
    color: 'var(--fg-primary)',
    borderTop: '1px solid var(--bd-subtle)',
    borderBottom: '1px solid var(--bd-subtle)',
  },
  '.cm-searchMatch': {
    backgroundColor: 'var(--bg-warning)',
    outline: '1px solid var(--bd-warning)',
  },
});

/** 根据 Markdown 围栏代码块语言名同步解析对应的 CodeMirror 语言对象 */
function resolveFenceLanguage(info: string): Language | null {
  const tag = info.trim().split(/\s+/)[0]?.toLowerCase() || '';
  switch (tag) {
    case 'js':
    case 'javascript':
    case 'mjs':
    case 'cjs':
      return javascript().language;
    case 'jsx':
      return javascript({ jsx: true }).language;
    case 'ts':
    case 'typescript':
    case 'mts':
    case 'cts':
      return javascript({ typescript: true }).language;
    case 'tsx':
      return javascript({ typescript: true, jsx: true }).language;
    case 'vue':
      return vue().language;
    case 'html':
    case 'htm':
      return html().language;
    case 'xml':
    case 'svg':
      return xml().language;
    case 'css':
      return css().language;
    case 'scss':
      return sass().language;
    case 'sass':
      return sass({ indented: true }).language;
    case 'less':
      return less().language;
    case 'json':
    case 'jsonc':
    case 'json5':
      return json().language;
    case 'py':
    case 'python':
      return python().language;
    case 'yml':
    case 'yaml':
      return yaml().language;
    case 'sql':
      return sql().language;
    case 'go':
    case 'golang':
      return go().language;
    case 'rs':
    case 'rust':
      return rust().language;
    case 'java':
      return java().language;
    case 'c':
    case 'cpp':
    case 'c++':
    case 'h':
    case 'hpp':
      return cpp().language;
    case 'php':
      return php().language;
    case 'sh':
    case 'bash':
    case 'zsh':
    case 'shell':
      return StreamLanguage.define(shell);
    case 'dockerfile':
    case 'docker':
      return StreamLanguage.define(dockerFile);
    case 'diff':
    case 'patch':
      return StreamLanguage.define(diff);
    case 'toml':
      return StreamLanguage.define(toml);
    case 'ini':
    case 'properties':
    case 'env':
      return StreamLanguage.define(properties);
    default:
      return null;
  }
}

/** 扩展名与常见配置文件名映射表，覆盖主流前后端语言与核心运维配置文件 */
function languageForPath(filePath: string): { ext: Extension; label: string; wrap: boolean } {
  const lower = filePath.toLowerCase();
  const base = lower.split('/').pop() || '';
  const dotIdx = base.lastIndexOf('.');
  const extName = dotIdx >= 0 ? base.slice(dotIdx) : '';

  // 特殊无扩展名或点文件识别
  if (base === 'dockerfile' || base.startsWith('dockerfile.') || extName === '.dockerfile') {
    return { ext: StreamLanguage.define(dockerFile), label: 'Dockerfile', wrap: false };
  }
  if (base === 'makefile' || base === 'gnumakefile') {
    return { ext: StreamLanguage.define(shell), label: 'Makefile', wrap: false };
  }
  if (
    base === '.babelrc' ||
    base === '.eslintrc' ||
    base === '.prettierrc' ||
    base === '.swcrc' ||
    base === '.jshintrc'
  ) {
    return { ext: json(), label: 'JSON', wrap: false };
  }
  if (
    base === '.env' ||
    base.startsWith('.env.') ||
    base === '.gitignore' ||
    base === '.dockerignore' ||
    base === '.eslintignore' ||
    base === '.prettierignore' ||
    base === '.npmrc' ||
    base === '.editorconfig' ||
    extName === '.env' ||
    extName === '.ini' ||
    extName === '.conf' ||
    extName === '.cfg' ||
    extName === '.properties'
  ) {
    return { ext: StreamLanguage.define(properties), label: '配置', wrap: false };
  }

  switch (extName) {
    case '.md':
    case '.markdown':
    case '.mdx':
      return {
        ext: markdown({
          codeLanguages: (info) => resolveFenceLanguage(info),
        }),
        label: 'Markdown',
        wrap: true,
      };
    case '.vue':
      return { ext: vue(), label: 'Vue', wrap: false };
    case '.ts':
    case '.mts':
    case '.cts':
      return { ext: javascript({ typescript: true }), label: 'TypeScript', wrap: false };
    case '.tsx':
      return { ext: javascript({ typescript: true, jsx: true }), label: 'TSX', wrap: false };
    case '.js':
    case '.mjs':
    case '.cjs':
      return { ext: javascript(), label: 'JavaScript', wrap: false };
    case '.jsx':
      return { ext: javascript({ jsx: true }), label: 'JSX', wrap: false };
    case '.json':
    case '.jsonc':
    case '.json5':
      return { ext: json(), label: 'JSON', wrap: false };
    case '.html':
    case '.htm':
    case '.svelte':
    case '.astro':
      return { ext: html(), label: 'HTML', wrap: false };
    case '.xml':
    case '.svg':
    case '.plist':
    case '.xsl':
    case '.xaml':
    case '.wxml':
      return { ext: xml(), label: 'XML', wrap: false };
    case '.css':
    case '.wxss':
      return { ext: css(), label: 'CSS', wrap: false };
    case '.scss':
      return { ext: sass(), label: 'SCSS', wrap: false };
    case '.sass':
      return { ext: sass({ indented: true }), label: 'Sass', wrap: false };
    case '.less':
      return { ext: less(), label: 'Less', wrap: false };
    case '.py':
    case '.pyw':
      return { ext: python(), label: 'Python', wrap: false };
    case '.yml':
    case '.yaml':
      return { ext: yaml(), label: 'YAML', wrap: false };
    case '.toml':
      return { ext: StreamLanguage.define(toml), label: 'TOML', wrap: false };
    case '.sql':
      return { ext: sql(), label: 'SQL', wrap: false };
    case '.go':
      return { ext: go(), label: 'Go', wrap: false };
    case '.rs':
      return { ext: rust(), label: 'Rust', wrap: false };
    case '.java':
      return { ext: java(), label: 'Java', wrap: false };
    case '.c':
    case '.h':
    case '.cc':
    case '.cpp':
    case '.cxx':
    case '.hpp':
    case '.hh':
      return { ext: cpp(), label: 'C/C++', wrap: false };
    case '.php':
      return { ext: php(), label: 'PHP', wrap: false };
    case '.sh':
    case '.bash':
    case '.zsh':
    case '.fish':
      return { ext: StreamLanguage.define(shell), label: 'Shell', wrap: false };
    case '.diff':
    case '.patch':
      return { ext: StreamLanguage.define(diff), label: 'Diff', wrap: false };
    default:
      return { ext: [], label: '纯文本', wrap: true };
  }
}

/**
 * CodeMirror 6 编辑器封装：
 * 负责行号、中文 IME 友好编辑、主流研发语言语法高亮、Cmd+S 保存和精确选区提取。
 */
export class CodeEditor {
  private readonly view: EditorView;
  private readonly langCompartment = new Compartment();
  private readonly wrapCompartment = new Compartment();
  private suppressChange = false;
  private currentLangLabel = '纯文本';
  private restoreRafId: number | undefined;

  constructor(
    container: HTMLElement,
    private readonly callbacks: {
      onChange: (value: string) => void;
      onSave: () => void;
      onSelectionChange: () => void;
      onQuoteSelection?: () => void;
      onAttachFile?: () => void;
      onScroll?: () => void;
    },
  ) {
    this.view = new EditorView({
      parent: container,
      state: this.buildState('', [], true),
    });
    this.view.scrollDOM.addEventListener(
      'scroll',
      () => {
        this.callbacks.onScroll?.();
      },
      { passive: true },
    );
  }

  private buildState(doc: string, langExt: Extension, wrap: boolean): EditorState {
    return EditorState.create({
      doc,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        drawSelection(),
        bracketMatching(),
        indentOnInput(),
        editorUiTheme,
        syntaxHighlighting(adaptiveHighlight),
        this.langCompartment.of(langExt),
        this.wrapCompartment.of(wrap ? EditorView.lineWrapping : []),
        keymap.of([
          {
            key: 'Mod-s',
            preventDefault: true,
            run: () => {
              this.callbacks.onSave();
              return true;
            },
          },
          {
            key: 'Mod-Shift-l',
            preventDefault: true,
            run: () => {
              this.callbacks.onAttachFile?.();
              return true;
            },
          },
          {
            key: 'Mod-l',
            preventDefault: true,
            run: () => {
              if (!this.view.state.selection.main.empty) {
                this.callbacks.onQuoteSelection?.();
                return true;
              }
              return false;
            },
          },
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !this.suppressChange) {
            this.callbacks.onChange(update.state.doc.toString());
          }
          if (update.selectionSet || update.docChanged) {
            this.callbacks.onSelectionChange();
          }
        }),
      ],
    });
  }

  /** 取消尚未执行的异步视口恢复帧，防止覆盖最新跳转或手动滚动 */
  private cancelPendingViewportRestore(): void {
    if (this.restoreRafId !== undefined) {
      window.cancelAnimationFrame(this.restoreRafId);
      this.restoreRafId = undefined;
    }
  }

  /** 无破坏切换文档内容并重置独立撤销历史，避免跨标签页误撤销 */
  setDocument(content: string, filePath: string): string {
    this.cancelPendingViewportRestore();
    const { ext, label, wrap } = languageForPath(filePath);
    this.currentLangLabel = label;
    this.suppressChange = true;
    try {
      this.view.setState(this.buildState(content, ext, wrap));
    } finally {
      this.suppressChange = false;
    }
    return label;
  }

  /** 清空编辑器内容与语言状态（关闭全部标签页时调用） */
  clearDocument(): void {
    this.setDocument('', '');
  }

  /** 在当前文档中替换文本（用于预览区勾选任务列表后同步源码并保留撤销栈） */
  replaceContent(nextContent: string): void {
    const current = this.view.state.doc.toString();
    if (current === nextContent) return;
    this.view.dispatch({
      changes: { from: 0, to: current.length, insert: nextContent },
    });
  }

  /** 定位项目搜索命中行，并将该行滚动到视野中央。 */
  jumpToLine(number: number): void {
    this.cancelPendingViewportRestore();
    const line = this.view.state.doc.line(Math.max(1, Math.min(number, this.view.state.doc.lines)));
    this.view.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: 'center' }) });
    this.view.focus();
  }

  /** 读取当前主光标字符偏移位置 */
  getCursorPos(): number {
    return this.view.state.selection.main.head;
  }

  /** 读取当前编辑器垂直滚动条像素偏移 */
  getScrollTop(): number {
    return this.view.scrollDOM.scrollTop;
  }

  /** 恢复指定光标位置与垂直滚动偏移（用于多标签页与历史栈秒切） */
  restoreViewport(cursorPos: number, scrollTop: number): void {
    this.cancelPendingViewportRestore();
    const clampedCursor = Math.max(0, Math.min(cursorPos, this.view.state.doc.length));
    const targetTop = Math.max(0, scrollTop);
    this.view.dispatch({ selection: { anchor: clampedCursor } });
    this.view.scrollDOM.scrollTop = targetTop;
    // 若容器刚从隐藏态切回可见或超长文档尚未完成首次布局测量，在下一帧补一次对齐
    if (targetTop > 0 && Math.abs(this.view.scrollDOM.scrollTop - targetTop) > 2) {
      this.restoreRafId = window.requestAnimationFrame(() => {
        this.restoreRafId = undefined;
        this.view.scrollDOM.scrollTop = targetTop;
      });
    }
  }

  /** 记录和恢复阅读位置，包含源码滚动偏移和光标。 */
  getReadingPosition() {
    return { cursor: this.getCursorPos(), top: this.getScrollTop() };
  }

  restoreReadingPosition(position: { cursor: number; top: number }): void {
    this.restoreViewport(position.cursor, position.top);
  }

  /** 获取当前全部文本内容 */
  getValue(): string {
    return this.view.state.doc.toString();
  }

  /** 获取当前语言标签 */
  getLanguageLabel(): string {
    return this.currentLangLabel;
  }

  /** 获取主光标所在行列及总行数 */
  getCursorSummary(): { line: number; col: number; lines: number } {
    const head = this.view.state.selection.main.head;
    const lineObj = this.view.state.doc.lineAt(head);
    return {
      line: lineObj.number,
      col: head - lineObj.from + 1,
      lines: this.view.state.doc.lines,
    };
  }

  /** 提取当前选区内容和起止行号 */
  getSelectionInfo(): SelectionInfo {
    const sel = this.view.state.selection.main;
    if (sel.empty) {
      return { hasSelection: false, text: '', startLine: 0, endLine: 0 };
    }
    const startLine = this.view.state.doc.lineAt(sel.from).number;
    const endPos =
      sel.to > sel.from && this.view.state.doc.lineAt(sel.to).from === sel.to
        ? sel.to - 1
        : sel.to;
    const endLine = this.view.state.doc.lineAt(endPos).number;
    return {
      hasSelection: true,
      text: this.view.state.sliceDoc(sel.from, sel.to),
      startLine,
      endLine,
    };
  }

  /** 计算当前选区在可视编辑器区域中的锚点位置，供浮动胶囊贴合选区末行定位 */
  getSelectionRect(): SelectionRect | null {
    const sel = this.view.state.selection.main;
    if (sel.empty) return null;

    const fromCoords = this.view.coordsAtPos(sel.from);
    const toCoords = this.view.coordsAtPos(sel.to);
    if (!fromCoords || !toCoords) return null;

    const editorRect = this.view.scrollDOM.getBoundingClientRect();
    const top = Math.min(fromCoords.top, toCoords.top);
    const bottom = Math.max(fromCoords.bottom, toCoords.bottom);
    if (bottom < editorRect.top || top > editorRect.bottom) {
      return null;
    }

    const headCoords = this.view.coordsAtPos(sel.head) ?? toCoords;
    return {
      top: Math.max(top, editorRect.top),
      bottom: Math.min(Math.max(headCoords.bottom, toCoords.bottom), editorRect.bottom),
      left: Math.min(fromCoords.left, toCoords.left),
      right: Math.max(fromCoords.right, toCoords.right),
      anchorX: headCoords.right,
    };
  }

  /** 将焦点切回编辑器 */
  focus(): void {
    this.view.focus();
  }
}
