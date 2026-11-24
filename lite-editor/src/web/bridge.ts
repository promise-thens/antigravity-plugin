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
 * MCP App 通信桥接层：
 * 1. 先注册通知回调再握手 connect()，防止漏掉首屏工具结果与主题变化；
 * 2. 内置最大并发 3 的排队限制，避免触发 Antigravity 单视图最多 4 个在途调用的上限；
 * 3. 封装主题跟随、updateModelContext 与外链安全打开能力探测。
 */
export class AppBridge {
  readonly app = new App({ name: 'Lite Editor', version: '0.1.0' }, {});
  private inFlight = 0;
  private waitQueue: Array<() => void> = [];
  private onToolOpenCallback?: (workspace: OpenWorkspaceResult) => void;

  /** 建立与 Antigravity 宿主的双向连接并同步初始主题 */
  async connect(onToolOpen: (workspace: OpenWorkspaceResult) => void): Promise<void> {
    this.onToolOpenCallback = onToolOpen;

    // 必须在 connect() 之前注册所有推送处理器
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

  /** 判断当前面板是否支持附加内容到对话上下文（global 视图无对话，自动返回 false） */
  canUpdateModelContext(): boolean {
    return Boolean(this.app.getHostCapabilities()?.updateModelContext);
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

  /** 通过宿主安全打开外部 http/https 链接 */
  async openExternalLink(url: string): Promise<boolean> {
    if (!this.app.getHostCapabilities()?.openLinks) return false;
    const res = await this.app.openLink({ url });
    return !res.isError;
  }

  /**
   * 带并发限流地调用同源 MCP Server 工具，统一解析 structuredContent 或文本报错。
   */
  async callTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    await this.acquireSlot();
    try {
      const result = await this.app.callServerTool({ name, arguments: args });
      if (result.isError) {
        const errText = result.content?.find((c) => c.type === 'text')?.text || `调用 ${name} 失败`;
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
