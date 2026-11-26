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
  type LanguageSupport,
  StreamLanguage,
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import { csharp, dart, kotlin, objectiveC, scala } from '@codemirror/legacy-modes/mode/clike';
import { cmake } from '@codemirror/legacy-modes/mode/cmake';
import { diff } from '@codemirror/legacy-modes/mode/diff';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { groovy } from '@codemirror/legacy-modes/mode/groovy';
import { http } from '@codemirror/legacy-modes/mode/http';
import { lua } from '@codemirror/legacy-modes/mode/lua';
import { nginx } from '@codemirror/legacy-modes/mode/nginx';
import { perl } from '@codemirror/legacy-modes/mode/perl';
import { powerShell } from '@codemirror/legacy-modes/mode/powershell';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { protobuf } from '@codemirror/legacy-modes/mode/protobuf';
import { r } from '@codemirror/legacy-modes/mode/r';
import { ruby } from '@codemirror/legacy-modes/mode/ruby';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { stylus } from '@codemirror/legacy-modes/mode/stylus';
import { swift } from '@codemirror/legacy-modes/mode/swift';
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
function resolveFenceLanguage(info: string): LanguageSupport | null {
  const tag = info.trim().split(/\s+/)[0]?.toLowerCase() || '';
  switch (tag) {
    case 'js':
    case 'javascript':
    case 'mjs':
    case 'cjs':
      return javascript();
    case 'jsx':
      return javascript({ jsx: true });
    case 'ts':
    case 'typescript':
    case 'mts':
    case 'cts':
      return javascript({ typescript: true });
    case 'tsx':
      return javascript({ typescript: true, jsx: true });
    case 'vue':
      return vue();
    case 'html':
    case 'htm':
      return html();
    case 'xml':
    case 'svg':
      return xml();
    case 'css':
      return css();
    case 'scss':
      return sass();
    case 'sass':
      return sass({ indented: true });
    case 'less':
      return less();
    case 'json':
    case 'jsonc':
    case 'json5':
      return json();
    case 'py':
    case 'python':
      return python();
    case 'yml':
    case 'yaml':
      return yaml();
    case 'sql':
      return sql();
    case 'go':
    case 'golang':
      return go();
    case 'rs':
    case 'rust':
      return rust();
    case 'java':
      return java();
    case 'c':
    case 'cpp':
    case 'c++':
    case 'h':
    case 'hpp':
      return cpp();
    case 'php':
      return php();
    default:
      return null;
  }
}

/** 扩展名与常见配置文件名映射表，覆盖前端、后端、配置、脚本与运维文件 */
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
  if (base === 'cmakelists.txt' || extName === '.cmake') {
    return { ext: StreamLanguage.define(cmake), label: 'CMake', wrap: false };
  }
  if (base === 'gemfile' || base === 'rakefile' || extName === '.rb') {
    return { ext: StreamLanguage.define(ruby), label: 'Ruby', wrap: false };
  }
  if (base === 'nginx.conf' || extName === '.nginx') {
    return { ext: StreamLanguage.define(nginx), label: 'Nginx', wrap: false };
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
          codeLanguages: (info) => resolveFenceLanguage(info)?.language ?? null,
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
    case '.styl':
    case '.stylus':
      return { ext: StreamLanguage.define(stylus), label: 'Stylus', wrap: false };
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
    case '.ps1':
      return { ext: StreamLanguage.define(powerShell), label: 'PowerShell', wrap: false };
    case '.swift':
      return { ext: StreamLanguage.define(swift), label: 'Swift', wrap: false };
    case '.kt':
    case '.kts':
      return { ext: StreamLanguage.define(kotlin), label: 'Kotlin', wrap: false };
    case '.cs':
      return { ext: StreamLanguage.define(csharp), label: 'C#', wrap: false };
    case '.dart':
      return { ext: StreamLanguage.define(dart), label: 'Dart', wrap: false };
    case '.scala':
      return { ext: StreamLanguage.define(scala), label: 'Scala', wrap: false };
    case '.m':
    case '.mm':
      return { ext: StreamLanguage.define(objectiveC), label: 'Obj-C', wrap: false };
    case '.lua':
      return { ext: StreamLanguage.define(lua), label: 'Lua', wrap: false };
    case '.diff':
    case '.patch':
      return { ext: StreamLanguage.define(diff), label: 'Diff', wrap: false };
    case '.proto':
      return { ext: StreamLanguage.define(protobuf), label: 'Protobuf', wrap: false };
    case '.http':
    case '.rest':
      return { ext: StreamLanguage.define(http), label: 'HTTP', wrap: false };
    case '.pl':
    case '.pm':
      return { ext: StreamLanguage.define(perl), label: 'Perl', wrap: false };
    case '.r':
      return { ext: StreamLanguage.define(r), label: 'R', wrap: false };
    case '.groovy':
    case '.gradle':
      return { ext: StreamLanguage.define(groovy), label: 'Groovy', wrap: false };
    default:
      return { ext: [], label: '纯文本', wrap: true };
  }
}

/**
 * CodeMirror 6 编辑器封装：
 * 负责行号、中文 IME 友好编辑、40+ 语言语法高亮、Cmd+S 保存和精确选区提取。
 */
export class CodeEditor {
  private readonly view: EditorView;
  private readonly langCompartment = new Compartment();
  private readonly wrapCompartment = new Compartment();
  private suppressChange = false;
  private currentLangLabel = '纯文本';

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

  /** 加载新文件到编辑器并重置撤销历史 */
  setDocument(content: string, filePath: string): string {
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
    const line = this.view.state.doc.line(Math.max(1, Math.min(number, this.view.state.doc.lines)));
    this.view.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: 'center' }) });
    this.view.focus();
  }

  /** 记录和恢复阅读位置，包含源码滚动偏移和光标。 */
  getReadingPosition() {
    return { cursor: this.view.state.selection.main.head, top: this.view.scrollDOM.scrollTop };
  }

  restoreReadingPosition(position: { cursor: number; top: number }): void {
    const cursor = Math.min(position.cursor, this.view.state.doc.length);
    this.view.dispatch({ selection: { anchor: cursor } });
    this.view.scrollDOM.scrollTop = position.top;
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
