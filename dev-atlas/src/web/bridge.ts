import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps';
import type { OpenWorkspaceResult } from '../shared/protocol.js';

const MAX_IN_FLIGHT = 3;

/**
 * Dev Atlas 统一前端通信桥接层：
 * 1. 先注册工具推送与主题切换监听器再握手 connect()；
 * 2. 限制最大并发在途请求数为 3（避免超出宿主单视图并发上限 4）；
 * 3. 封装 updateModelContext、sendMessage、openLink 与 toggle-aux-pane 文件跳转。
 */
export class AppBridge {
  // 同步声明 Dev Atlas v1.5.6 前端桥接版本
  readonly app = new App({ name: 'Dev Atlas', version: '1.5.6' }, {});
  private inFlight = 0;
  private waitQueue: Array<() => void> = [];
  private onToolOpenCallback?: (workspace: OpenWorkspaceResult) => void;

  /** 建立与 Antigravity 宿主的双向连接并同步初始主题 */
  async connect(onToolOpen: (workspace: OpenWorkspaceResult) => void): Promise<void> {
    this.onToolOpenCallback = onToolOpen;

    this.app.ontoolresult = (result) => {
      if (result.isError) return;
      const payload = result.structuredContent as OpenWorkspaceResult | undefined;
      if (payload && typeof payload.rootPath === 'string') {
        this.onToolOpenCallback?.(payload);
      }
    };

    this.app.onhostcontextchanged = (ctx) => {
      this.applyHostTheme(ctx);
    };

    await this.app.connect();

    const initialCtx = this.app.getHostContext();
    if (initialCtx) {
      this.applyHostTheme(initialCtx);
    }
  }

  /** 将宿主下发的主题和 CSS 变量实时同步到文档根节点 */
  private applyHostTheme(ctx: McpUiHostContext): void {
    if (ctx.theme) {
      applyDocumentTheme(ctx.theme);
    }
    if (ctx.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
    if (ctx.styles?.css?.fonts) {
      applyHostFonts(ctx.styles.css.fonts);
    }
  }

  /** 判断当前面板是否支持附带模型上下文（global 视图无对话） */
  canUpdateModelContext(): boolean {
    return Boolean(this.app.getHostCapabilities()?.updateModelContext);
  }

  /** 判断当前面板是否支持向当前对话直接发送用户消息（global 视图无对话） */
  canSendMessage(): boolean {
    return Boolean(this.app.getHostCapabilities()?.message);
  }

  /** 附带文本上下文到用户的下一条消息 */
  async attachModelContext(text: string): Promise<void> {
    await this.app.updateModelContext({
      content: [{ type: 'text', text }],
    });
  }

  /** 清空已附加的待发送模型上下文 */
  async clearModelContext(): Promise<void> {
    await this.app.updateModelContext({ content: [] });
  }

  /** 在会话侧边栏模式中向当前对话发送指令消息 */
  async sendMessage(text: string): Promise<boolean> {
    if (!this.canSendMessage()) return false;
    const res = await this.app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text }],
    });
    return !res.isError;
  }

  /** 通过宿主安全打开外部 http/https 链接 */
  async openExternalLink(url: string): Promise<boolean> {
    if (!this.app.getHostCapabilities()?.openLinks) return false;
    const res = await this.app.openLink({ url });
    return !res.isError;
  }

  /** 带并发限流地调用同源 MCP Server 工具 */
  async callTool<T>(
    name: string,
    args: Record<string, unknown> = {},
    stillNeeded?: () => boolean,
  ): Promise<T> {
    await this.acquireSlot();
    try {
      // 拿到空位时再检查选择，跳过排队期间已被用户切走的路线与源码请求。
      if (stillNeeded && !stillNeeded()) throw new DOMException('已切换选择', 'AbortError');
      const result = await this.app.callServerTool({ name, arguments: args });
      if (result.isError) {
        const errText =
          result.content?.find((c) => c.type === 'text')?.text || `调用 ${name} 失败`;
        throw new Error(errText);
      }
      if (result.structuredContent !== undefined) {
        return result.structuredContent as T;
      }
      const rawText = result.content?.find((c) => c.type === 'text')?.text;
      if (rawText) {
        return JSON.parse(rawText) as T;
      }
      return {} as T;
    } finally {
      this.releaseSlot();
    }
  }

  private acquireSlot(): Promise<void> {
    if (this.inFlight < MAX_IN_FLIGHT) {
      this.inFlight += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waitQueue.push(() => {
        this.inFlight += 1;
        resolve();
      });
    });
  }

  private releaseSlot(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    const next = this.waitQueue.shift();
    if (next) next();
  }
}
