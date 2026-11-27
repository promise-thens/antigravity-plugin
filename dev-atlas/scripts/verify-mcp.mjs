import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';

// 允许在临时目录验证本次打出的安装包，避免误测本机已安装的旧版。
const INSTALL_DIR = process.env.DEV_ATLAS_VERIFY_DIR || path.join(os.homedir(), '.gemini', 'config', 'plugins', 'dev-atlas');
const INSTALL_BIN = path.join(INSTALL_DIR, 'bin', 'start-server.sh');
const TRACK_HOOK_BIN = path.join(INSTALL_DIR, 'bin', 'track-workspace.sh');

/**
 * 端到端验证已安装到 ~/.gemini/config/plugins/dev-atlas/ 的 Dev Atlas 插件：
 * 1. 全程使用独立临时 GITNEXUS_HOME 与 dataDir，绝不污染用户真实 ~/.gitnexus/registry.json；
 * 2. 验证按 conversationId 隔离的活跃工作区追踪钩子；
 * 3. 验证 ui://dev-atlas/app.html 单文件 CSP 合规性与双引擎 UI 元素；
 * 4. 验证工具可见性隔离（open_dev_atlas / atlas_* 模型可见，所有 app_* 仅 App 可见）；
 * 5. 验证文件工作台：目录列表、CRUD（新建/重命名/删除）、内容搜索、SHA-256 冲突检测、路径越界拦截；
 * 6. 验证代码地图与业务路线：后台 --index-only 扫描零污染、前端 API 提取、isVendor 标注、processId/previewLines、两档删除。
 */
async function main() {
  const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'dev-atlas-verify-'));
  const dataDir = path.join(tempBase, 'plugin-data');
  const gitnexusHome = path.join(tempBase, 'gitnexus-home');
  const workspaceA = path.join(tempBase, 'sample-order-app');
  const workspaceB = path.join(tempBase, 'other-workspace');

  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(gitnexusHome, { recursive: true });
  await fs.mkdir(path.join(workspaceA, 'src', 'api'), { recursive: true });
  await fs.mkdir(path.join(workspaceA, 'src', 'views'), { recursive: true });
  await fs.mkdir(path.join(workspaceA, 'public', 'cdn'), { recursive: true });
  await fs.mkdir(workspaceB, { recursive: true });

  // 构造兼具文件编辑、前后端 API 调用、自定义子目录全栈配对（Vue + Spring + Express）、执行流与 CDN 静态噪音的测试仓库
  await fs.mkdir(path.join(workspaceA, 'web-ui', 'src', 'api'), { recursive: true });
  await fs.mkdir(path.join(workspaceA, 'web-ui', 'src', 'views'), { recursive: true });
  await fs.mkdir(path.join(workspaceA, 'java-serve', 'src', 'main', 'java', 'com', 'demo'), {
    recursive: true,
  });
  await fs.mkdir(path.join(workspaceA, 'node-serve', 'src', 'routes'), { recursive: true });

  await fs.writeFile(
    path.join(workspaceA, 'web-ui', 'package.json'),
    JSON.stringify({
      name: 'web-ui',
      private: true,
      dependencies: { vue: '^3.5.0', axios: '^1.7.0' },
      devDependencies: { vite: '^6.0.0' },
    }),
    'utf8',
  );
  await fs.writeFile(
    path.join(workspaceA, 'web-ui', 'vite.config.ts'),
    [
      'export default {',
      '  server: {',
      '    proxy: {',
      '      "/api": { target: "http://localhost:8080", changeOrigin: true },',
      '      "/prod-api": {',
      '        target: "http://localhost:9090",',
      '        changeOrigin: true,',
      '        rewrite: (p) => p.replace(/^\\/prod-api/, "")',
      '      }',
      '    }',
      '  }',
      '};',
    ].join('\n'),
    'utf8',
  );
  // 补充模块内 *Api.ts 文件，覆盖 enum Api + defHttp 对象首参及 const + postAction 拼接写法
  await fs.mkdir(path.join(workspaceA, 'web-ui', 'src', 'views', 'report'), { recursive: true });
  await fs.writeFile(
    path.join(workspaceA, 'web-ui', 'src', 'views', 'report', 'reportApi.ts'),
    [
      'import { defHttp } from "@/utils/http/axios";',
      'import { postAction } from "@/api/manage";',
      '// 兼容 axios.post(\'/...\') 与 defHttp.get({ url: \'/fake-comment-route\' })',
      '/* enum FakeApi { Demo = \'/...\' } */',
      'enum Api {',
      '  List = "/prod-api/czgs-report/report/list",',
      '}',
      'const REPORT_BASE = "/gateway-x/report";',
      'export function fetchReportList(params: Record<string, any>): Promise<any> {',
      '  return defHttp.get<any>({ url: Api.List, params });',
      '}',
      'export const exportReport = (data: Record<string, any>) => {',
      '  return postAction(REPORT_BASE + "/export", data);',
      '};',
    ].join('\n'),
    'utf8',
  );
  await fs.writeFile(
    path.join(workspaceA, 'web-ui', 'src', 'api', 'orderApi.ts'),
    [
      'import axios from "axios";',
      'export function cancelOrderApi(id: string) {',
      '  return axios.post(`/api/orders/${id}/cancel`);',
      '}',
    ].join('\n'),
    'utf8',
  );
  await fs.writeFile(
    path.join(workspaceA, 'web-ui', 'src', 'views', 'OrderDetail.vue'),
    [
      '<template><button @click="handleCancel">取消订单</button></template>',
      '<script setup lang="ts">',
      'import { cancelOrderApi } from "@/api/orderApi";',
      'function handleCancel(id: string) {',
      '  return cancelOrderApi(id);',
      '}',
      '</script>',
    ].join('\n'),
    'utf8',
  );
  await fs.writeFile(
    path.join(workspaceA, 'java-serve', 'pom.xml'),
    '<project><dependencies><dependency><groupId>org.springframework.boot</groupId></dependency></dependencies></project>\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(
      workspaceA,
      'java-serve',
      'src',
      'main',
      'java',
      'com',
      'demo',
      'OrderController.java',
    ),
    [
      'package com.demo;',
      'import org.springframework.web.bind.annotation.*;',
      'import org.springframework.scheduling.annotation.Scheduled;',
      '',
      '@RestController',
      '@RequestMapping("/orders")',
      'public class OrderController {',
      '  @PostMapping("/{id}/cancel")',
      '  public String cancelOrder(String id) {',
      '    return "cancelled:" + id;',
      '  }',
      '',
      '  @Scheduled(cron = "0 */5 * * * *")',
      '  public void closeExpiredOrders() {',
      '  }',
      '}',
    ].join('\n'),
    'utf8',
  );
  // 补充 3 层多模块微服务 + XXL-JOB（@XxlJob / @JobHandler + IJobHandler）+ Javadoc class 干扰测试
  await fs.mkdir(
    path.join(
      workspaceA,
      'server',
      'czgs-report',
      'czgs-report-biz',
      'src',
      'main',
      'java',
      'cn',
      'demo',
      'report',
    ),
    { recursive: true },
  );
  await fs.mkdir(
    path.join(
      workspaceA,
      'server',
      'czgs-report',
      'czgs-report-biz',
      'src',
      'main',
      'resources',
    ),
    { recursive: true },
  );
  await fs.writeFile(
    path.join(workspaceA, 'server', 'czgs-report', 'pom.xml'),
    '<project><packaging>pom</packaging><modules><module>czgs-report-biz</module></modules></project>\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(workspaceA, 'server', 'czgs-report', 'czgs-report-biz', 'pom.xml'),
    '<project><dependencies><dependency><groupId>org.springframework.boot</groupId></dependency></dependencies></project>\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(
      workspaceA,
      'server',
      'czgs-report',
      'czgs-report-biz',
      'src',
      'main',
      'resources',
      'application.yml',
    ),
    ['server:', '  servlet:', '    context-path: /czgs-report'].join('\n'),
    'utf8',
  );
  await fs.writeFile(
    path.join(
      workspaceA,
      'server',
      'czgs-report',
      'czgs-report-biz',
      'src',
      'main',
      'java',
      'cn',
      'demo',
      'report',
      'ReportController.java',
    ),
    [
      'package cn.demo.report;',
      'import org.springframework.web.bind.annotation.*;',
      '/**',
      ' * 报表控制器 class 注释干扰测试',
      ' */',
      '@RestController',
      '@RequestMapping(API_PREFIX)',
      'public class ReportController {',
      '  private static final String API_PREFIX = "/report";',
      '  @GetMapping("/list")',
      '  public String listReports() { return "ok"; }',
      '  @RequestMapping("/export")',
      '  public String exportReport() { return "ok"; }',
      '}',
    ].join('\n'),
    'utf8',
  );
  await fs.writeFile(
    path.join(
      workspaceA,
      'server',
      'czgs-report',
      'czgs-report-biz',
      'src',
      'main',
      'java',
      'cn',
      'demo',
      'report',
      'ReportSyncJob.java',
    ),
    [
      'package cn.demo.report;',
      'import com.xxl.job.core.handler.annotation.XxlJob;',
      'public class ReportSyncJob {',
      '  @XxlJob("syncDailyReportJob")',
      '  public void syncDailyReport() {}',
      '}',
    ].join('\n'),
    'utf8',
  );
  await fs.writeFile(
    path.join(
      workspaceA,
      'server',
      'czgs-report',
      'czgs-report-biz',
      'src',
      'main',
      'java',
      'cn',
      'demo',
      'report',
      'LegacyReportHandler.java',
    ),
    [
      'package cn.demo.report;',
      'import com.xxl.job.core.handler.IJobHandler;',
      'import com.xxl.job.core.handler.annotation.JobHandler;',
      '@JobHandler("legacyReportJob")',
      'public class LegacyReportHandler extends IJobHandler {',
      '  public void execute() {}',
      '}',
    ].join('\n'),
    'utf8',
  );
  await fs.writeFile(
    path.join(workspaceA, 'node-serve', 'package.json'),
    JSON.stringify({ name: 'node-serve', private: true, dependencies: { express: '^4.19.0' } }),
    'utf8',
  );
  await fs.writeFile(
    path.join(workspaceA, 'node-serve', 'src', 'app.js'),
    [
      'import express from "express";',
      'import paymentRouter from "./routes/payment.js";',
      'const app = express();',
      'app.use("/payments", paymentRouter);',
    ].join('\n'),
    'utf8',
  );
  await fs.writeFile(
    path.join(workspaceA, 'node-serve', 'src', 'routes', 'payment.js'),
    [
      'import express from "express";',
      'const router = express.Router();',
      'function refundPayment(req, res) { res.json({ ok: true }); }',
      'router.post("/:id/refund", refundPayment);',
      'export default router;',
    ].join('\n'),
    'utf8',
  );

  await fs.writeFile(
    path.join(workspaceA, 'README.md'),
    '# Sample Order App\n\n- [ ] 待完成下单链路联调\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(workspaceA, 'src', 'api', 'orderApi.js'),
    [
      'import request from "@/router/axios";',
      'export function createOrderApi(data) {',
      '  return request({',
      '    url: "/api/order/create",',
      '    method: "post",',
      '    data',
      '  });',
      '}',
    ].join('\n'),
    'utf8',
  );
  await fs.writeFile(
    path.join(workspaceA, 'src', 'views', 'OrderPage.vue'),
    [
      '<template><div>Order</div></template>',
      '<script>',
      'import { createOrderApi } from "../api/orderApi.js";',
      'export default {',
      '  methods: {',
      '    handleSubmit() {',
      '      // createOrderApi() 的示例文字不应成为源码定位目标。',
      '      return createOrderApi({ sku: "SKU-1" });',
      '    }',
      '  }',
      '};',
      '</script>',
    ].join('\n'),
    'utf8',
  );
  await fs.writeFile(
    path.join(workspaceA, 'public', 'cdn', 'vendor-v20220706.js'),
    'export function vendorInit() { return 1; }\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(workspaceA, 'src', 'inventory.ts'),
    [
      'export function checkInventory(sku: string, qty: number): boolean {',
      '  if (!sku || qty <= 0) return false;',
      '  return qty < 100;',
      '}',
      '',
      'export function reserveInventory(sku: string, qty: number): void {',
      '  if (!checkInventory(sku, qty)) {',
      '    throw new Error("库存不足");',
      '  }',
      '}',
    ].join('\n'),
    'utf8',
  );
  await fs.writeFile(
    path.join(workspaceA, 'src', 'order.ts'),
    [
      'import { reserveInventory } from "./inventory.js";',
      '',
      'export function persistOrder(orderId: string): string {',
      '  return `saved:${orderId}`;',
      '}',
      '',
      'export function submitOrder(sku: string, qty: number): string {',
      '  reserveInventory(sku, qty);',
      '  return persistOrder(`${sku}-${qty}`);',
      '}',
    ].join('\n'),
    'utf8',
  );
  await fs.writeFile(
    path.join(workspaceA, 'src', 'order.test.ts'),
    [
      'import { submitOrder } from "./order.js";',
      'export function runTest() {',
      '  return submitOrder("SKU-1", 1);',
      '}',
    ].join('\n'),
    'utf8',
  );

  execFileSync('git', ['init'], { cwd: workspaceA, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspaceA });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: workspaceA });
  execFileSync('git', ['add', '.'], { cwd: workspaceA });
  execFileSync('git', ['commit', '-m', 'init sample order app'], {
    cwd: workspaceA,
    stdio: 'ignore',
  });

  // 1. 测试按 conversationId 隔离的活跃工作区追踪钩子
  for (const [convId, dir] of [
    ['conv-dev-A', workspaceA],
    ['conv-dev-B', workspaceB],
  ]) {
    const hookOut = execFileSync('bash', [TRACK_HOOK_BIN], {
      input: JSON.stringify({
        conversationId: convId,
        workspacePaths: [dir],
        cwd: dir,
      }),
      env: { ...process.env, PLUGIN_ROOT: INSTALL_DIR, PLUGIN_DATA: dataDir },
      encoding: 'utf8',
    });
    assert.equal(hookOut.trim(), '{}', 'track-workspace.sh 必须静默输出 {}');
  }

  const realWorkspaceA = await fs.realpath(workspaceA);
  const realWorkspaceB = await fs.realpath(workspaceB);

  const transport = new StdioClientTransport({
    command: 'bash',
    args: [INSTALL_BIN, `--data-dir=${dataDir}`],
    cwd: INSTALL_DIR,
    env: {
      ...process.env,
      GITNEXUS_HOME: gitnexusHome,
      PLUGIN_DATA: dataDir,
    },
  });

  const client = new Client({ name: 'dev-atlas-verifier', version: '1.0.0' });

  try {
    await client.connect(transport);

    // 2. 校验 capabilities、单文件 HTML 与 CSP 合规性
    const caps = client.getServerCapabilities();
    assert.ok(caps?.tools, 'Server 必须声明 tools 能力');
    assert.ok(caps?.resources, 'Server 必须声明 resources 能力');

    const { resources } = await client.listResources();
    const uiRes = resources.find((r) => r.uri === 'ui://dev-atlas/app.html');
    assert.ok(uiRes, 'resources/list 必须包含 ui://dev-atlas/app.html');
    assert.equal(uiRes.mimeType, 'text/html;profile=mcp-app');

    const readRes = await client.readResource({ uri: 'ui://dev-atlas/app.html' });
    const htmlItem = readRes.contents[0];
    assert.ok(htmlItem && 'text' in htmlItem, 'resources/read 必须返回 HTML 文本');
    const html = htmlItem.text;
    assert.ok(
      html.length > 10_000 && Buffer.byteLength(html, 'utf8') < 10 * 1024 * 1024,
      '单文件 HTML 体积需非空且小于 10 MiB',
    );
    assert.ok(!/<script[^>]+src=/i.test(html), '严禁外链 <script src=...>');
    assert.ok(!/<link[^>]+rel=["']stylesheet["']/i.test(html), '严禁外链样式表');
    assert.ok(/<style[\s>]/i.test(html), '样式必须已内联进单文件 HTML');
    assert.ok(html.includes('[hidden]{display:none!important}'));
    assert.ok(html.includes('color-scheme'));
    assert.ok(
      html.includes('cm-host') &&
        html.includes('btn-view-stack') &&
        html.includes('data-mode="files"') &&
        !html.includes('data-mode="processes"') &&
        /(?:class="atlas-seg-btn active"[^>]*data-mode="files"|data-mode="files"[^>]*class="atlas-seg-btn active")/.test(
          html,
        ) &&
        html.includes('btn-symbol-trace') &&
        html.includes('btn-symbol-neighbors') &&
        html.includes('--editor-selection') &&
        html.includes('--selection-pill-kbd-bg') &&
        /data-theme=["']?dark["']?/.test(html) &&
        html.includes('.selection-pill kbd') &&
        html.includes('项目文件') &&
        html.includes('biz-mindmap-stage') &&
        html.includes('biz-read-pane') &&
        html.includes('modal-workspace-group') &&
        html.includes('btn-new-workspace-group') &&
        html.includes('btn-pick-native-folders') &&
        html.includes('group-selected-folders') &&
        html.includes('atlas-context-menu') &&
        html.includes('data-action="research-default"') &&
        html.includes('data-research-angle="trace"') &&
        html.includes('研究此线'),
      '单文件 HTML 必须包含 CodeMirror、步骤视图、默认激活的项目文件树模式、符号追踪切换、业务思维导图、纯阅读面板、多文件夹组合弹窗以及节点右键 AI 研究菜单',
    );

    // 3. 校验工具可见性隔离
    const { tools } = await client.listTools();
    const openTool = tools.find((t) => t.name === 'open_dev_atlas');
    assert.ok(openTool, '必须存在 open_dev_atlas 工具');
    assert.equal(openTool._meta?.ui?.resourceUri, 'ui://dev-atlas/app.html');
    assert.deepEqual(
      openTool._meta?.['com.google.antigravity/ui']?.entrypoints.map((e) => e.type).sort(),
      ['aux_pane', 'global'],
    );

    for (const modelToolName of [
      'atlas_list_workspaces',
      'atlas_search_symbols',
      'atlas_inspect_route',
      'atlas_project_overview',
      'atlas_save_project_overview',
      'atlas_save_business_flow',
      'atlas_list_business_flows',
      'atlas_ack_business_flows',
    ]) {
      const t = tools.find((item) => item.name === modelToolName);
      assert.ok(t, `必须存在模型可见工具 ${modelToolName}`);
      assert.equal(t._meta?.ui?.visibility, undefined, `${modelToolName} 不应隐藏于模型`);
    }

    const appTools = tools.filter((t) => t.name.startsWith('app_'));
    assert.equal(
      appTools.length,
      36,
      '12 个文件工作台工具 + 21 个图谱与业务树工具 + 3 个组合工作区工具共计 36 个 app_* 内部工具',
    );
    for (const t of appTools) {
      assert.deepEqual(t._meta?.ui?.visibility, ['app'], `${t.name} 必须设置 visibility: ["app"]`);
    }

    // 4. 按 conversationId 打开工作台，确认不同对话准确落地到各自的活跃目录
    const openA = await client.request(
      {
        method: 'tools/call',
        params: {
          name: 'open_dev_atlas',
          arguments: {},
          _meta: { 'antigravity.google/conversation_id': 'conv-dev-A' },
        },
      },
      CallToolResultSchema,
    );
    assert.equal(openA.structuredContent?.rootPath, realWorkspaceA);

    const openB = await client.request(
      {
        method: 'tools/call',
        params: {
          name: 'open_dev_atlas',
          arguments: { tab: 'code' },
          _meta: { 'antigravity.google/conversation_id': 'conv-dev-B' },
        },
      },
      CallToolResultSchema,
    );
    assert.equal(openB.structuredContent?.rootPath, realWorkspaceB);
    assert.equal(openB.structuredContent?.initialTab, 'code');

    // 5. 验证文件编辑器侧全套 CRUD、全文搜索、SHA-256 冲突检测与路径越界拦截
    const listRoot = await client.callTool({
      name: 'app_list_dir',
      arguments: { rootPath: realWorkspaceA, relPath: '' },
    });
    assert.ok(listRoot.structuredContent.entries.some((e) => e.name === 'README.md'));

    await client.callTool({
      name: 'app_fs_mutate',
      arguments: {
        rootPath: realWorkspaceA,
        action: 'create_file',
        targetRelPath: 'notes/tmp.md',
      },
    });
    const readTmp = await client.callTool({
      name: 'app_read_file',
      arguments: { rootPath: realWorkspaceA, relPath: 'notes/tmp.md' },
    });
    const writeV1 = await client.callTool({
      name: 'app_write_file',
      arguments: {
        rootPath: realWorkspaceA,
        relPath: 'notes/tmp.md',
        content: '# V1\nhello dev-atlas\n',
        expectedHash: readTmp.structuredContent.hash,
      },
    });
    assert.equal(writeV1.structuredContent.saved, true);

    // 模拟外部进程改写磁盘文件后触发 SHA-256 冲突检测
    await fs.writeFile(path.join(realWorkspaceA, 'notes', 'tmp.md'), '# External Edit\n', 'utf8');
    const conflictRes = await client.callTool({
      name: 'app_write_file',
      arguments: {
        rootPath: realWorkspaceA,
        relPath: 'notes/tmp.md',
        content: '# Editor Edit\n',
        expectedHash: writeV1.structuredContent.hash,
      },
    });
    assert.equal(conflictRes.structuredContent.conflict, true, '必须准确检出外部文件写入冲突');
    assert.ok(conflictRes.structuredContent.diskContent.includes('External Edit'));

    const searchContentRes = await client.callTool({
      name: 'app_search_files',
      arguments: { rootPath: realWorkspaceA, query: 'reserveInventory', mode: 'content' },
    });
    assert.ok(
      searchContentRes.structuredContent.hits.some((h) => h.relPath === 'src/order.ts'),
      '全文内容搜索必须命中 src/order.ts',
    );

    await client.callTool({
      name: 'app_fs_mutate',
      arguments: {
        rootPath: realWorkspaceA,
        action: 'rename',
        targetRelPath: 'notes/tmp.md',
        newRelPath: 'notes/renamed.md',
      },
    });
    await client.callTool({
      name: 'app_fs_mutate',
      arguments: {
        rootPath: realWorkspaceA,
        action: 'delete',
        targetRelPath: 'notes',
      },
    });

    const fsEscape = await client.callTool({
      name: 'app_read_file',
      arguments: { rootPath: realWorkspaceA, relPath: '../../etc/passwd' },
    });
    assert.equal(fsEscape.isError, true, '文件编辑器读取必须拦截路径越界');

    // 6. 启动后台 --index-only 扫描并验证零污染
    const scanStart = await client.callTool({
      name: 'app_scan_project',
      arguments: { repoPath: realWorkspaceA, force: false },
    });
    const jobId = scanStart.structuredContent.job.id;
    let finalJob = scanStart.structuredContent.job;
    const deadline = Date.now() + 90_000;
    while (
      (finalJob.status === 'running' || finalJob.status === 'queued') &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 500));
      const poll = await client.callTool({
        name: 'app_get_scan_job',
        arguments: { jobId },
      });
      finalJob = poll.structuredContent.job;
    }
    assert.equal(
      finalJob.status,
      'completed',
      `扫描必须成功完成，当前状态=${finalJob.status}，日志=${(finalJob.logs || []).join(' | ')}`,
    );

    for (const pollutedFile of ['AGENTS.md', 'CLAUDE.md', '.claude']) {
      const exists = await fs
        .access(path.join(realWorkspaceA, pollutedFile))
        .then(() => true)
        .catch(() => false);
      assert.equal(exists, false, `--index-only 扫描严禁生成 ${pollutedFile}`);
    }

    // 7. 验证前端 API 映射、vendor 降噪、执行流 & 源码高亮摘要
    // 在同一份索引和源码上对照完整目录，避免后续删除索引影响对照结果。
    async function verifySidebarRoutes(repoPath, full) {
      const sidebar = await client.callTool({
        name: 'app_get_code_catalog', arguments: { repoPath, routesOnly: true },
      });
      assert.deepEqual(sidebar.structuredContent, { repoPath: full.repoPath, routes: full.routes });
    }
    const catalogRes = await client.callTool({
      name: 'app_get_code_catalog',
      arguments: { repoPath: realWorkspaceA },
    });
    await verifySidebarRoutes(realWorkspaceA, catalogRes.structuredContent);
    assert.equal(
      typeof catalogRes.structuredContent.totalProcesses,
      'number',
      'app_get_code_catalog 必须返回图谱中真实的执行流总数 totalProcesses',
    );
    assert.ok(
      catalogRes.structuredContent.totalProcesses >= catalogRes.structuredContent.processes.length,
      'totalProcesses 不得小于当前返回的 processes 数量',
    );
    assert.ok(
      catalogRes.structuredContent.processLimit >= 5000,
      '执行流查询上限 processLimit 必须放宽至 >= 5000',
    );
    const feApiRoute = catalogRes.structuredContent.routes.find(
      (r) => r.route === 'POST /api/order/create',
    );
    assert.ok(feApiRoute && feApiRoute.fnName === 'createOrderApi', '必须提取前端 API 路由');
    assert.ok(
      !catalogRes.structuredContent.routes.some(
        (r) => r.route.includes('/...') || r.route.includes('/fake-comment-route'),
      ),
      '前端路由提取必须剥离注释并过滤 /... 等占位示例，严禁误报假路由',
    );

    // 验证任意命名子目录的前端 API、Java Spring 与 Node Express 路由提取及跨端自动配对
    const subFeRoute = catalogRes.structuredContent.routes.find(
      (r) => r.route === 'POST /api/orders/${id}/cancel',
    );
    assert.ok(
      subFeRoute && subFeRoute.pairedBackendRoute === 'POST /orders/{id}/cancel',
      'web-ui 子目录前端接口必须自动剥离 /api 并与 Spring 路由配对',
    );
    const springRoute = catalogRes.structuredContent.routes.find(
      (r) => r.route === 'POST /orders/{id}/cancel' && r.framework === 'spring',
    );
    assert.ok(
      springRoute &&
        springRoute.fnName === 'cancelOrder' &&
        springRoute.pairedFrontendApis?.length >= 1,
      '必须提取 Java Spring 路由并回写关联前端 API',
    );
    const expressRoute = catalogRes.structuredContent.routes.find(
      (r) => r.route === 'POST /payments/:id/refund' && r.framework === 'express',
    );
    assert.ok(
      expressRoute && expressRoute.fnName === 'refundPayment',
      '必须提取 Node Express 挂载前缀路由与处理函数',
    );

    const crossGraph = await client.callTool({
      name: 'app_get_route_graph',
      arguments: { repoPath: realWorkspaceA, route: 'POST /api/orders/${id}/cancel' },
    });
    assert.ok(
      crossGraph.structuredContent.nodes.some((n) => n.label === 'OrderDetail.vue') &&
        crossGraph.structuredContent.nodes.some((n) => n.label === 'cancelOrderApi') &&
        crossGraph.structuredContent.nodes.some((n) =>
          (n.filePath || '').includes('OrderController.java'),
        ),
      '跨端路由图必须串联 OrderDetail.vue -> cancelOrderApi -> OrderController.java',
    );

    // 验证全仓侦察工具（子项目角色、跨端配对、Spring 定时任务暗线）
    const overviewSnap = await client.callTool({
      name: 'atlas_project_overview',
      arguments: { repoPath: realWorkspaceA },
    });
    assert.ok(
      overviewSnap.structuredContent.subprojects.some(
        (s) => s.dir === 'web-ui' && s.role === 'frontend',
      ) &&
        overviewSnap.structuredContent.subprojects.some(
          (s) => s.dir === 'java-serve' && s.frameworks.includes('Java Spring'),
        ) &&
        overviewSnap.structuredContent.subprojects.some(
          (s) => s.dir === 'node-serve' && s.frameworks.includes('Node Express'),
        ) &&
        overviewSnap.structuredContent.subprojects.some(
          (s) =>
            s.dir === 'server/czgs-report/czgs-report-biz' &&
            s.frameworks.includes('Java Spring'),
        ),
      'atlas_project_overview 必须准确识别前后端任意命名及 3 层多模块子目录与技术栈',
    );
    assert.ok(
      overviewSnap.structuredContent.pairedRoutes.some(
        (p) =>
          p.normalizedPath === '/orders/{param}/cancel' &&
          p.matchKind === 'suffix_prefix_stripped',
      ) &&
        overviewSnap.structuredContent.pairedRoutes.some(
          (p) =>
            p.frontend?.route === 'GET /prod-api/czgs-report/report/list' &&
            p.backend?.route === 'GET /report/list' &&
            p.matchKind === 'suffix_prefix_stripped',
        ) &&
        overviewSnap.structuredContent.pairedRoutes.some(
          (p) =>
            p.frontend?.route === 'POST /gateway-x/report/export' &&
            p.backend?.route === 'ALL /report/export' &&
            p.matchKind === 'suffix_prefix_stripped',
        ),
      'atlas_project_overview 必须返回剥离双层及未知网关前缀后的跨端配对结果',
    );
    assert.ok(
      overviewSnap.structuredContent.backgroundEntries.some(
        (b) => b.name === 'closeExpiredOrders' && b.kind === 'cron' && b.framework === 'spring',
      ) &&
        overviewSnap.structuredContent.backgroundEntries.some(
          (b) =>
            b.name === 'syncDailyReport' &&
            b.kind === 'cron' &&
            b.framework === 'xxl-job' &&
            b.trigger.includes('@XxlJob("syncDailyReportJob")'),
        ) &&
        overviewSnap.structuredContent.backgroundEntries.some(
          (b) => b.name === 'LegacyReportHandler' && b.kind === 'cron' && b.framework === 'xxl-job',
        ),
      'atlas_project_overview 必须捕获 @Scheduled 及 XXL-JOB (@XxlJob / @JobHandler) 定时任务暗线',
    );

    const feRouteGraph = await client.callTool({
      name: 'app_get_route_graph',
      arguments: { repoPath: realWorkspaceA, route: 'POST /api/order/create' },
    });
    assert.ok(
      feRouteGraph.structuredContent.nodes.some((n) => n.label === 'OrderPage.vue'),
      '前端 API 路由图必须识别出页面调用源 OrderPage.vue',
    );
    const apiNode = feRouteGraph.structuredContent.nodes.find((n) => n.label === 'createOrderApi');
    assert.ok(Array.isArray(apiNode?.previewLines) && apiNode.previewLines.length >= 1);
    // 验证选中具体 Vue 方法时能同时定位方法范围与真实调用行。
    const caller = feRouteGraph.structuredContent.nodes.find(n => n.label === 'handleSubmit');
    assert.deepEqual([caller?.startLine, caller?.endLine, caller?.callLine], [6, 9, 8]);

    if (catalogRes.structuredContent.processes.length > 0) {
      const firstProc = catalogRes.structuredContent.processes[0];
      const procGraph = await client.callTool({
        name: 'app_get_process_graph',
        arguments: {
          repoPath: realWorkspaceA,
          processName: firstProc.name,
          processId: firstProc.id,
          includeTests: false,
        },
      });
      assert.ok(procGraph.structuredContent.nodes.length >= 1);
    }

    const vendorSearch = await client.callTool({
      name: 'app_search_symbols',
      arguments: { repoPath: realWorkspaceA, query: 'vendorInit', includeTests: false },
    });
    const vendorHit = vendorSearch.structuredContent.hits.find((h) => h.name === 'vendorInit');
    assert.ok(vendorHit?.isVendor === true, 'public/cdn 符号必须标记 isVendor: true');

    // 验证「项目文件」完整目录树展开具体文件时使用的单文件符号列表接口
    const orderFileSyms = await client.callTool({
      name: 'app_get_file_symbols',
      arguments: { repoPath: realWorkspaceA, filePath: 'src/order.ts', includeTests: false },
    });
    const orderNames = orderFileSyms.structuredContent.hits.map((h) => h.name);
    assert.ok(
      orderNames.includes('persistOrder') && orderNames.includes('submitOrder'),
      'app_get_file_symbols 必须返回 src/order.ts 内的 persistOrder 与 submitOrder',
    );
    assert.ok(
      orderFileSyms.structuredContent.hits.every((h) => h.filePath === 'src/order.ts'),
      'app_get_file_symbols 返回的符号路径必须精确归属目标文件',
    );
    assert.ok(
      orderNames.indexOf('persistOrder') < orderNames.indexOf('submitOrder'),
      'app_get_file_symbols 返回结果必须按源码行号升序排列',
    );

    const invFileSyms = await client.callTool({
      name: 'app_get_file_symbols',
      arguments: { repoPath: realWorkspaceA, filePath: 'src/inventory.ts', includeTests: false },
    });
    const invNames = invFileSyms.structuredContent.hits.map((h) => h.name);
    assert.ok(
      invNames.includes('checkInventory') && invNames.includes('reserveInventory'),
      'app_get_file_symbols 必须返回 src/inventory.ts 内的 checkInventory 与 reserveInventory',
    );

    // 回归校验：并发调用图谱查询与单文件符号查询时，MCP 响应帧严禁被 GitNexus stdout 静音吞包
    if (catalogRes.structuredContent.processes.length > 0) {
      const firstProc = catalogRes.structuredContent.processes[0];
      const concurrentPromise = Promise.all([
        client.callTool({
          name: 'app_get_process_graph',
          arguments: {
            repoPath: realWorkspaceA,
            processName: firstProc.name,
            processId: firstProc.id,
            includeTests: false,
          },
        }),
        client.callTool({
          name: 'app_get_file_symbols',
          arguments: { repoPath: realWorkspaceA, filePath: 'src/order.ts', includeTests: false },
        }),
        client.callTool({
          name: 'app_search_symbols',
          arguments: { repoPath: realWorkspaceA, query: 'submitOrder', includeTests: false },
        }),
      ]);
      const [concProcGraph, concFileSyms, concSearch] = await Promise.race([
        concurrentPromise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('并发 MCP 工具调用超时（疑为 stdout 静音吞包）')), 10_000),
        ),
      ]);
      assert.ok(concProcGraph.structuredContent.nodes.length >= 1, '并发执行流图必须正常返回');
      assert.ok(concFileSyms.structuredContent.hits.length >= 2, '并发文件符号查询必须正常返回');
      assert.ok(concSearch.structuredContent.hits.length >= 1, '并发符号搜索必须正常返回');
    }

    // 验证模型按名称片段定位入口后，可以直接用 UID 读取该定义的调用图。
    const modelSearch = await client.callTool({
      name: 'atlas_search_symbols',
      arguments: { repoPath: realWorkspaceA, query: 'submit', includeTests: false },
    });
    const entry = modelSearch.structuredContent.hits.find((hit) => hit.name === 'submitOrder');
    assert.equal(entry?.filePath, 'src/order.ts');
    const byUid = await client.callTool({
      name: 'atlas_inspect_route',
      arguments: { repoPath: realWorkspaceA, sourceKind: 'symbol', target: entry.uid },
    });
    assert.ok(byUid.structuredContent.graph.nodes.some((node) => node.symbolUid === entry.uid));

    // 验证按需实时多步执行流追踪（跨文件 2 跳）与 1 跳上下游影响模式切换
    const submitTraceGraph = await client.callTool({
      name: 'app_get_symbol_graph',
      arguments: {
        repoPath: realWorkspaceA,
        uid: entry.uid,
        name: 'submitOrder',
        filePath: 'src/order.ts',
        includeTests: false,
      },
    });
    const traceNodes = submitTraceGraph.structuredContent.nodes;
    assert.equal(
      submitTraceGraph.structuredContent.summary?.viewMode,
      'trace',
      'app_get_symbol_graph 默认必须返回 viewMode: "trace" 多步执行流',
    );
    const submitCenter = traceNodes.find((n) => n.label === 'submitOrder');
    const reserveNode = traceNodes.find((n) => n.label === 'reserveInventory');
    const persistNode = traceNodes.find((n) => n.label === 'persistOrder');
    const checkNode = traceNodes.find(
      (n) => n.label === 'checkInventory' && n.filePath === 'src/inventory.ts',
    );
    assert.ok(submitCenter && submitCenter.role === 'center', '多步执行流必须包含中心节点 submitOrder');
    assert.ok(reserveNode && persistNode, '多步执行流必须包含 1 跳下游 reserveInventory 与 persistOrder');
    assert.ok(
      checkNode && checkNode.layer >= submitCenter.layer + 2,
      '多步执行流必须跨文件向下追到第 2 跳 checkInventory (src/inventory.ts)',
    );

    // 面板分段加载必须保留相同的调用边与风险结果，独立影响面查询使用相同的深度。
    const symbolArgs = { repoPath: realWorkspaceA, uid: entry.uid, name: 'submitOrder', includeTests: false };
    const [earlyGraph, lateImpact] = await Promise.all([
      client.callTool({ name: 'app_get_symbol_graph', arguments: { ...symbolArgs, deferImpact: true } }),
      client.callTool({ name: 'app_get_symbol_impact', arguments: symbolArgs }),
    ]);
    assert.ok(!earlyGraph.isError, earlyGraph.content[0]?.text);
    assert.ok(!lateImpact.isError, lateImpact.content[0]?.text);
    assert.deepEqual(earlyGraph.structuredContent.edges, submitTraceGraph.structuredContent.edges);
    assert.equal(earlyGraph.structuredContent.summary.risk, undefined);
    assert.equal(lateImpact.structuredContent.risk, submitTraceGraph.structuredContent.summary.risk);
    assert.equal(lateImpact.structuredContent.impactedCount, submitTraceGraph.structuredContent.summary.impactedCount);

    const submitNeighborGraph = await client.callTool({
      name: 'app_get_symbol_graph',
      arguments: {
        repoPath: realWorkspaceA,
        uid: entry.uid,
        name: 'submitOrder',
        filePath: 'src/order.ts',
        includeTests: false,
        viewMode: 'neighborhood',
      },
    });
    assert.equal(
      submitNeighborGraph.structuredContent.summary?.viewMode,
      'neighborhood',
      '切换 neighborhood 模式后必须返回 viewMode: "neighborhood"',
    );
    const neighborNodes = submitNeighborGraph.structuredContent.nodes;
    assert.ok(
      neighborNodes.some((n) => n.label === 'reserveInventory') &&
        neighborNodes.some((n) => n.label === 'persistOrder'),
      '上下游影响模式必须包含直接下游 reserveInventory 与 persistOrder',
    );
    assert.ok(
      !neighborNodes.some((n) => n.label === 'checkInventory'),
      '1 跳上下游影响模式不应包含第 2 跳节点 checkInventory',
    );

    const inspectRes = await client.callTool({
      name: 'atlas_inspect_route',
      arguments: {
        repoPath: realWorkspaceA,
        sourceKind: 'symbol',
        target: 'submitOrder',
        includeSnippets: true,
      },
    });
    assert.ok(inspectRes.structuredContent.snippets.length >= 1);

    // 8. 验证项目概览、业务逻辑树、共用代码双向反查、全景导出及两档删除
    const saveOvRes = await client.callTool({
      name: 'atlas_save_project_overview',
      arguments: {
        repoPath: realWorkspaceA,
        summary: '订单交易与库存履约示例系统',
        problemSolved: '串联前端下单/取消交互、后端订单状态流转与库存预占释放',
        actors: ['买家', '定时任务'],
        modules: [
          { name: 'web-ui', path: 'web-ui', role: 'frontend', techStack: 'Vue3', summary: '下单与订单详情页' },
          { name: 'java-serve', path: 'java-serve', role: 'backend', techStack: 'Java Spring', summary: '订单接口与定时关单' },
        ],
      },
    });
    assert.equal(saveOvRes.structuredContent.overview.summary, '订单交易与库存履约示例系统');

    const saveFlowRes = await client.callTool({
      name: 'atlas_save_business_flow',
      arguments: {
        repoPath: realWorkspaceA,
        title: '提交订单与库存预占',
        description: '验证库存充足后预占并落库订单',
        tags: ['订单', '库存'],
        domainPath: ['交易', '订单'],
        actor: '买家',
        triggerKind: 'ui_action',
        entryLabel: '下单页 → 提交订单按钮',
        sourceKind: 'symbol',
        sourceRef: 'submitOrder',
        steps: [
          {
            id: 's1',
            title: '提交下单请求',
            summary: '入口接收 SKU 与数量',
            lane: '订单入口',
            confidence: 'verified',
            codeRefs: [{ symbolName: 'submitOrder', filePath: 'src/order.ts', line: 7 }],
          },
          {
            id: 's2',
            title: '校验并预占库存',
            summary: '检查可用库存并扣减',
            lane: '库存模块',
            confidence: 'verified',
            codeRefs: [{ symbolName: 'reserveInventory', filePath: 'src/inventory.ts', line: 6 }],
          },
        ],
      },
    });
    const flowId = saveFlowRes.structuredContent.flow.id;

    // 再保存两条共用 reserveInventory 且含待确认步骤的业务动作，以及一条含取数口径/公式/页面联动的全栈业务动作
    await client.callTool({
      name: 'atlas_save_business_flow',
      arguments: {
        repoPath: realWorkspaceA,
        title: '用户取消待付款订单',
        description: '买家取消待付款订单并释放预占库存',
        domainPath: ['交易', '订单'],
        actor: '买家',
        triggerKind: 'ui_action',
        entryLabel: 'OrderDetail.vue → 取消订单',
        sourceKind: 'route',
        sourceRef: 'POST /orders/{id}/cancel',
        steps: [
          {
            id: 'c1',
            title: '校验待付款状态',
            summary: '前端隐藏已付款按钮，后端待补充状态校验',
            lane: '前端交互',
            confidence: 'unconfirmed',
            evidenceNote: '仅前端隐藏按钮，后端未见校验',
            codeRefs: [{ symbolName: 'cancelOrderApi', filePath: 'web-ui/src/api/orderApi.ts', line: 2 }],
          },
          {
            id: 'c2',
            title: '释放预占库存',
            summary: '复用库存释放能力恢复可用库存',
            lane: '库存模块',
            confidence: 'inferred',
            codeRefs: [{ symbolName: 'reserveInventory', filePath: 'src/inventory.ts', line: 6 }],
          },
        ],
      },
    });

    const saveRichFlowRes = await client.callTool({
      name: 'atlas_save_business_flow',
      arguments: {
        repoPath: realWorkspaceA,
        title: '智能中枢安全模拟与储量测算',
        description: '后端按井场字典聚合测点温压均值，前端根据调节流量重算液位高度并驱动罐体展示',
        domainPath: ['运行监测', '智能中枢'],
        actor: '运行人员',
        triggerKind: 'ui_action',
        entryLabel: '智能中枢 → 安全模拟面板（调节流量）',
        sourceKind: 'route',
        sourceRef: 'GET /report/list',
        steps: [
          {
            id: 'r1',
            title: '按井场字典查询最新温压并求均值',
            summary: '后端根据字典筛选在用井场，取最新一条温度与压力测点求算术平均值返回给前端。',
            lane: '后端取数与计算',
            confidence: 'verified',
            dataSources: [
              {
                source: 't_well_telemetry / sys_dict_data',
                fields: ['well_id', 'well_pressure', 'well_temp', 'collect_time'],
                filter: 'dict_type="well_site" 且 status=1，按 collect_time DESC 取各井场最新 1 条',
              },
            ],
            inputs: ['wellGroupCode（井场分组编码）'],
            outputs: ['avgPressure（平均井口压力）', 'avgTemp（平均温度）', 'totalBrineVolume（卤水总体积）'],
            formula: 'avgPressure = sum(well_pressure) / validWellCount; avgTemp = sum(well_temp) / validWellCount',
            rules: ['过滤 well_pressure 为 null 或 <= 0 的无效测点', '后端返回字段为 totalBrineVolume'],
            codeRefs: [
              {
                symbolName: 'listReports',
                filePath: 'server/czgs-report/czgs-report-biz/src/main/java/cn/demo/report/ReportController.java',
                line: 10,
              },
            ],
          },
          {
            id: 'r2',
            title: '按调节流量重算液位高度与安全距离',
            summary: '用户拖动流量滑块后，前端扣减出液量并结合罐体截面积重算液位与安全距离。',
            lane: '前端计算与画布联动',
            confidence: 'verified',
            inputs: ['totalBrineVolume（卤水总体积）', 'flowRate（调节流量）', 'tankCrossArea（罐体截面积）', 'tankTotalHeight（罐体总高）'],
            outputs: ['liquidHeight（液位高度）', 'gasColumnHeight（气柱高度）', 'safetyDistance（安全距离）'],
            formula: 'liquidHeight = (totalBrineVolume - flowRate * deltaTime) / tankCrossArea; safetyDistance = tankTotalHeight - liquidHeight',
            rules: ['liquidHeight 夹紧在 [0, tankTotalHeight] 之间'],
            uiEffect: '依据 liquidHeight 占 tankTotalHeight 的比例实时调整罐体液位高度与气柱区域，并在 safetyDistance 低于阈值时触发警戒提示。',
            codeRefs: [
              {
                symbolName: 'fetchReportList',
                filePath: 'web-ui/src/views/report/reportApi.ts',
                line: 7,
              },
            ],
          },
        ],
      },
    });
    const richFlowId = saveRichFlowRes.structuredContent.flow.id;
    assert.equal(
      saveRichFlowRes.structuredContent.flow.steps[0].dataSources?.[0]?.source,
      't_well_telemetry / sys_dict_data',
      'atlas_save_business_flow 必须完整持久化 dataSources / formula / uiEffect 等结构化字段',
    );

    const queryFlowsRes = await client.callTool({
      name: 'atlas_list_business_flows',
      arguments: { repoPath: realWorkspaceA, query: 't_well_telemetry' },
    });
    assert.equal(
      queryFlowsRes.structuredContent.flows.length,
      1,
      'atlas_list_business_flows 按表名关键词过滤必须精准命中对应业务路线',
    );
    assert.equal(queryFlowsRes.structuredContent.flows[0].id, richFlowId);

    const findBizRes = await client.callTool({
      name: 'app_find_business_by_code',
      arguments: {
        repoPath: realWorkspaceA,
        symbolName: 'reserveInventory',
        filePath: 'src/inventory.ts',
      },
    });
    assert.equal(
      findBizRes.structuredContent.refs.length,
      2,
      'app_find_business_by_code 必须反查出共用 reserveInventory 的 2 个业务动作',
    );

    const invSymGraph = await client.callTool({
      name: 'app_get_symbol_graph',
      arguments: {
        repoPath: realWorkspaceA,
        name: 'reserveInventory',
        filePath: 'src/inventory.ts',
      },
    });
    assert.equal(
      invSymGraph.structuredContent.summary?.linkedBusinessFlows?.length,
      2,
      '符号图谱 summary.linkedBusinessFlows 必须携带反向关联的业务动作列表',
    );

    const exportRes = await client.callTool({
      name: 'app_export_business_flow_md',
      arguments: { repoPath: realWorkspaceA, flowId },
    });
    assert.ok(exportRes.structuredContent.markdown.includes('```mermaid'));

    const exportRichRes = await client.callTool({
      name: 'app_export_business_flow_md',
      arguments: { repoPath: realWorkspaceA, flowId: richFlowId },
    });
    assert.ok(
      exportRichRes.structuredContent.markdown.includes('t_well_telemetry / sys_dict_data') &&
        exportRichRes.structuredContent.markdown.includes('liquidHeight =') &&
        exportRichRes.structuredContent.markdown.includes('页面联动：'),
      'app_export_business_flow_md 必须导出取数来源、计算公式与页面联动说明',
    );

    const exportTreeRes = await client.callTool({
      name: 'app_export_business_tree_md',
      arguments: { repoPath: realWorkspaceA },
    });
    assert.ok(
      exportTreeRes.structuredContent.markdown.includes('订单交易与库存履约示例系统') &&
        exportTreeRes.structuredContent.markdown.includes('**交易**') &&
        exportTreeRes.structuredContent.markdown.includes('用户取消待付款订单') &&
        exportTreeRes.structuredContent.markdown.includes('t_well_telemetry / sys_dict_data') &&
        exportTreeRes.structuredContent.markdown.includes('待确认'),
      'app_export_business_tree_md 必须导出包含项目概览、业务逻辑树、结构化口径和待确认提示的 Markdown 手册',
    );

    // 验证文件级 SHA-256 精准标脏与局部增量更新闭环
    const beforeChangeFlows = await client.callTool({
      name: 'atlas_list_business_flows',
      arguments: { repoPath: realWorkspaceA },
    });
    assert.ok(
      beforeChangeFlows.structuredContent.flows.every((f) => f.stale === false),
      '刚保存的业务路线初始应均为最新状态 (stale: false)',
    );

    const reportCtrlRel =
      'server/czgs-report/czgs-report-biz/src/main/java/cn/demo/report/ReportController.java';
    await fs.writeFile(
      path.join(realWorkspaceA, reportCtrlRel),
      [
        'package cn.demo.report;',
        'import org.springframework.web.bind.annotation.*;',
        '@RestController',
        '@RequestMapping("/report")',
        'public class ReportController {',
        '  @GetMapping("/list")',
        '  public String listReports() { return "updated"; }',
        '}',
      ].join('\n'),
      'utf8',
    );

    const afterChangeFlows = await client.callTool({
      name: 'atlas_list_business_flows',
      arguments: { repoPath: realWorkspaceA },
    });
    const staleRichFlow = afterChangeFlows.structuredContent.flows.find((f) => f.id === richFlowId);
    const untouchedFlows = afterChangeFlows.structuredContent.flows.filter(
      (f) => f.id !== richFlowId,
    );
    assert.ok(
      staleRichFlow &&
        staleRichFlow.stale === true &&
        staleRichFlow.changedFiles?.includes(reportCtrlRel) &&
        staleRichFlow.changedStepIds?.includes('r1') &&
        !staleRichFlow.changedStepIds?.includes('r2'),
      '修改单个源码文件后应仅标脏命中该文件的业务及具体步骤 (r1)',
    );
    assert.ok(
      untouchedFlows.every((f) => f.stale === false),
      '未修改关联文件的其他业务路线严禁被误伤标脏',
    );

    // 携带原 id 做局部增量更新并验证指纹刷新恢复最新态
    await client.callTool({
      name: 'atlas_save_business_flow',
      arguments: {
        id: richFlowId,
        repoPath: realWorkspaceA,
        title: staleRichFlow.title,
        description: staleRichFlow.description,
        domainPath: staleRichFlow.domainPath,
        actor: staleRichFlow.actor,
        triggerKind: staleRichFlow.triggerKind,
        entryLabel: staleRichFlow.entryLabel,
        sourceKind: staleRichFlow.sourceKind,
        sourceRef: staleRichFlow.sourceRef,
        steps: staleRichFlow.steps.map((s) =>
          s.id === 'r1' ? { ...s, summary: '已根据最新 ReportController.java 增量核对温压均值口径。' } : s,
        ),
      },
    });
    const syncedFlows = await client.callTool({
      name: 'atlas_list_business_flows',
      arguments: { repoPath: realWorkspaceA },
    });
    const syncedRich = syncedFlows.structuredContent.flows.find((f) => f.id === richFlowId);
    assert.ok(
      syncedRich && syncedRich.stale === false && !syncedRich.changedFiles?.length,
      '携带原 id 局部增量保存后必须刷新文件指纹并清除 stale 标记',
    );

    // 验证 atlas_ack_business_flows 仅刷指纹、不改内容，且支持并发防覆盖与缺失文件保留标脏
    const orderFileAbs = path.join(realWorkspaceA, 'src', 'order.ts');
    const originalOrderCode = await fs.readFile(orderFileAbs, 'utf8');
    await fs.writeFile(
      orderFileAbs,
      `${originalOrderCode}\n// 仅补充注释，未改变下单与库存预占业务口径\n`,
      'utf8',
    );
    const beforeAckFlows = await client.callTool({
      name: 'atlas_list_business_flows',
      arguments: { repoPath: realWorkspaceA },
    });
    const staleOrderFlow = beforeAckFlows.structuredContent.flows.find((f) => f.id === flowId);
    assert.ok(
      staleOrderFlow &&
        staleOrderFlow.stale === true &&
        staleOrderFlow.changedFiles?.includes('src/order.ts'),
      '追加注释后对应业务路线必须被精确标脏',
    );

    const ackCleanRes = await client.callTool({
      name: 'atlas_ack_business_flows',
      arguments: {
        repoPath: realWorkspaceA,
        flowIds: [flowId, 'non-existent-id'],
      },
    });
    assert.equal(ackCleanRes.structuredContent.acknowledged.length, 1);
    assert.equal(ackCleanRes.structuredContent.acknowledged[0].id, flowId);
    assert.equal(ackCleanRes.structuredContent.acknowledged[0].stillStale, false);
    assert.deepEqual(ackCleanRes.structuredContent.acknowledged[0].missingFiles, []);
    assert.deepEqual(ackCleanRes.structuredContent.notFoundIds, ['non-existent-id']);

    const afterAckFlows = await client.callTool({
      name: 'atlas_list_business_flows',
      arguments: { repoPath: realWorkspaceA },
    });
    const cleanOrderFlow = afterAckFlows.structuredContent.flows.find((f) => f.id === flowId);
    assert.ok(
      cleanOrderFlow && cleanOrderFlow.stale === false && !cleanOrderFlow.changedFiles?.length,
      'atlas_ack_business_flows 刷新指纹后必须清除 stale 标记',
    );
    assert.equal(cleanOrderFlow.title, staleOrderFlow.title);
    assert.equal(cleanOrderFlow.description, staleOrderFlow.description);
    assert.deepEqual(cleanOrderFlow.domainPath, staleOrderFlow.domainPath);
    assert.deepEqual(cleanOrderFlow.steps, staleOrderFlow.steps);
    assert.deepEqual(cleanOrderFlow.edges, staleOrderFlow.edges);
    assert.equal(cleanOrderFlow.updatedAt, staleOrderFlow.updatedAt, '仅刷指纹严禁篡改路线内容与 updatedAt');

    // 验证并行调用 atlas_save_business_flow 与 atlas_ack_business_flows 不会互相覆盖
    await fs.writeFile(
      orderFileAbs,
      `${originalOrderCode}\n// 第二次仅注释调整，触发并发测试\n`,
      'utf8',
    );
    await fs.writeFile(
      path.join(realWorkspaceA, reportCtrlRel),
      [
        'package cn.demo.report;',
        'import org.springframework.web.bind.annotation.*;',
        '@RestController',
        '@RequestMapping("/report")',
        'public class ReportController {',
        '  @GetMapping("/list")',
        '  public String listReports() { return "updated-v2"; }',
        '}',
      ].join('\n'),
      'utf8',
    );
    const concurrentSummary = '并行更新 ReportController.java 后的最新温压均值口径。';
    await Promise.all([
      client.callTool({
        name: 'atlas_save_business_flow',
        arguments: {
          id: richFlowId,
          repoPath: realWorkspaceA,
          title: syncedRich.title,
          description: syncedRich.description,
          domainPath: syncedRich.domainPath,
          actor: syncedRich.actor,
          triggerKind: syncedRich.triggerKind,
          entryLabel: syncedRich.entryLabel,
          sourceKind: syncedRich.sourceKind,
          sourceRef: syncedRich.sourceRef,
          steps: syncedRich.steps.map((s) =>
            s.id === 'r1' ? { ...s, summary: concurrentSummary } : s,
          ),
        },
      }),
      client.callTool({
        name: 'atlas_ack_business_flows',
        arguments: { repoPath: realWorkspaceA, flowIds: [flowId] },
      }),
    ]);
    const afterConcurrentFlows = await client.callTool({
      name: 'atlas_list_business_flows',
      arguments: { repoPath: realWorkspaceA },
    });
    const concurrentOrder = afterConcurrentFlows.structuredContent.flows.find((f) => f.id === flowId);
    const concurrentRich = afterConcurrentFlows.structuredContent.flows.find(
      (f) => f.id === richFlowId,
    );
    assert.ok(
      concurrentOrder &&
        concurrentOrder.stale === false &&
        concurrentRich &&
        concurrentRich.stale === false &&
        concurrentRich.steps.find((s) => s.id === 'r1')?.summary === concurrentSummary,
      '并行调用 save 与 ack 必须由队列串行落盘，严禁互相覆盖并均恢复 stale: false',
    );

    // 验证锚定源码文件缺失时，acknowledgeFlows 不得强行清零而必须如实保留 stale 状态
    await fs.rm(orderFileAbs, { force: true });
    const ackMissingRes = await client.callTool({
      name: 'atlas_ack_business_flows',
      arguments: { repoPath: realWorkspaceA, flowIds: [flowId] },
    });
    assert.equal(ackMissingRes.structuredContent.acknowledged[0].stillStale, true);
    assert.ok(
      ackMissingRes.structuredContent.acknowledged[0].missingFiles.includes('src/order.ts'),
      '缺失锚定文件时必须在 missingFiles 中如实返回',
    );
    const afterMissingFlows = await client.callTool({
      name: 'atlas_list_business_flows',
      arguments: { repoPath: realWorkspaceA },
    });
    const missingOrderFlow = afterMissingFlows.structuredContent.flows.find((f) => f.id === flowId);
    assert.ok(
      missingOrderFlow &&
        missingOrderFlow.stale === true &&
        missingOrderFlow.changedFiles?.includes('src/order.ts'),
      '锚定文件缺失后重新查询仍应保持 stale: true 且列出缺失文件',
    );

    const delIndexRes = await client.callTool({
      name: 'app_delete_project',
      arguments: { repoPath: realWorkspaceA, mode: 'index_only' },
    });
    assert.equal(delIndexRes.structuredContent.deletedIndex, true);
    assert.equal(delIndexRes.structuredContent.deletedFlows, false);

    const flowsLeft = await client.callTool({
      name: 'app_list_business_flows',
      arguments: { repoPath: realWorkspaceA },
    });
    assert.equal(flowsLeft.structuredContent.flows.length, 3, '仅删索引必须保留所有业务路线');
    assert.equal(
      flowsLeft.structuredContent.overview?.summary,
      '订单交易与库存履约示例系统',
      '仅删索引必须保留项目业务概览',
    );

    const delAllRes = await client.callTool({
      name: 'app_delete_project',
      arguments: { repoPath: realWorkspaceA, mode: 'all' },
    });
    assert.equal(delAllRes.structuredContent.deletedFlows, true);

    // 9. 验证「多文件夹组合项目」跨独立仓库联合检索、跨仓接口配对、符号追踪与业务路线标脏闭环
    const splitFrontend = path.join(tempBase, 'split-frontend');
    const splitBackend = path.join(tempBase, 'split-backend');
    await fs.mkdir(path.join(splitFrontend, 'src', 'api'), { recursive: true });
    await fs.mkdir(path.join(splitFrontend, 'src', 'views'), { recursive: true });
    await fs.mkdir(path.join(splitBackend, 'src', 'main', 'java', 'com', 'split'), {
      recursive: true,
    });

    await fs.writeFile(
      path.join(splitFrontend, 'package.json'),
      JSON.stringify({
        name: 'split-frontend',
        private: true,
        dependencies: { vue: '^3.5.0', axios: '^1.7.0' },
        devDependencies: { vite: '^6.0.0' },
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(splitFrontend, 'vite.config.ts'),
      'export default { server: { proxy: { "/api": { target: "http://localhost:8080" } } } };\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(splitFrontend, 'src', 'api', 'orderApi.ts'),
      [
        'import axios from "axios";',
        'export function cancelSplitOrderApi(id: string) {',
        '  return axios.post(`/api/orders/${id}/cancel`);',
        '}',
      ].join('\n'),
      'utf8',
    );
    await fs.writeFile(
      path.join(splitFrontend, 'src', 'views', 'OrderDetail.vue'),
      [
        '<template><button @click="onCancel">取消</button></template>',
        '<script setup lang="ts">',
        'import { cancelSplitOrderApi } from "@/api/orderApi";',
        'function onCancel(id: string) {',
        '  return cancelSplitOrderApi(id);',
        '}',
        '</script>',
      ].join('\n'),
      'utf8',
    );

    await fs.writeFile(
      path.join(splitBackend, 'pom.xml'),
      '<project><dependencies><dependency><groupId>org.springframework.boot</groupId></dependency></dependencies></project>\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(splitBackend, 'src', 'main', 'java', 'com', 'split', 'SplitOrderController.java'),
      [
        'package com.split;',
        'import org.springframework.web.bind.annotation.*;',
        'import org.springframework.scheduling.annotation.Scheduled;',
        '@RestController',
        '@RequestMapping("/orders")',
        'public class SplitOrderController {',
        '  @PostMapping("/{id}/cancel")',
        '  public String cancelSplitOrder(String id) {',
        '    return "split-cancelled:" + id;',
        '  }',
        '  @Scheduled(cron = "0 */10 * * * *")',
        '  public void cleanupSplitOrders() {}',
        '}',
      ].join('\n'),
      'utf8',
    );

    const realSplitFe = await fs.realpath(splitFrontend);
    const realSplitBe = await fs.realpath(splitBackend);

    const saveGroupRes = await client.callTool({
      name: 'app_save_workspace_group',
      arguments: {
        name: '前后端分仓联调组',
        folders: [
          { path: realSplitFe, alias: 'web-fe' },
          { path: realSplitBe, alias: 'java-be' },
        ],
      },
    });
    const groupObj = saveGroupRes.structuredContent.group;
    assert.ok(groupObj?.id, 'app_save_workspace_group 必须生成组合项目 ID');
    const groupRef = `group:${groupObj.id}`;

    const wsListRes = await client.callTool({ name: 'atlas_list_workspaces', arguments: {} });
    assert.ok(
      wsListRes.structuredContent.workspaceGroups.some(
        (g) => g.repoPath === groupRef && g.folders.length === 2,
      ),
      'atlas_list_workspaces 必须返回新建的组合项目与成员清单',
    );

    const openGroupRes = await client.callTool({
      name: 'open_dev_atlas',
      arguments: { rootPath: '前后端分仓联调组', tab: 'code' },
    });
    assert.equal(openGroupRes.structuredContent.rootPath, groupRef);
    assert.equal(openGroupRes.structuredContent.activeGroup?.name, '前后端分仓联调组');

    // 验证组合文件树、跨仓全文搜索、读写以及顶层成员保护
    const groupTopDir = await client.callTool({
      name: 'app_list_dir',
      arguments: { rootPath: groupRef, relPath: '' },
    });
    assert.deepEqual(
      groupTopDir.structuredContent.entries.map((e) => e.relPath),
      ['web-fe', 'java-be'],
      '组合顶层目录必须按别名列出成员文件夹',
    );

    const groupContentSearch = await client.callTool({
      name: 'app_search_files',
      arguments: { rootPath: groupRef, query: 'cancelSplitOrder', mode: 'content' },
    });
    assert.ok(
      groupContentSearch.structuredContent.hits.some((h) => h.relPath === 'web-fe/src/api/orderApi.ts') &&
        groupContentSearch.structuredContent.hits.some((h) =>
          h.relPath.startsWith('java-be/') && h.relPath.endsWith('SplitOrderController.java'),
        ),
      '组合项目全文搜索必须同时命中分散的前端与后端成员文件',
    );

    const readSplitFeFile = await client.callTool({
      name: 'app_read_file',
      arguments: { rootPath: groupRef, relPath: 'web-fe/src/api/orderApi.ts' },
    });
    assert.equal(readSplitFeFile.structuredContent.relPath, 'web-fe/src/api/orderApi.ts');

    const delMemberErr = await client.callTool({
      name: 'app_fs_mutate',
      arguments: { rootPath: groupRef, action: 'delete', targetRelPath: 'web-fe' },
    });
    assert.equal(delMemberErr.isError, true, '必须拦截直接删除组合项目顶层成员文件夹');

    const crossRenameErr = await client.callTool({
      name: 'app_fs_mutate',
      arguments: {
        rootPath: groupRef,
        action: 'rename',
        targetRelPath: 'web-fe/src/api/orderApi.ts',
        newRelPath: 'java-be/orderApi.ts',
      },
    });
    assert.equal(crossRenameErr.isError, true, '必须拦截跨成员文件夹移动文件');

    // 扫描组合项目并校验零污染
    const groupScanStart = await client.callTool({
      name: 'app_scan_project',
      arguments: { repoPath: groupRef, force: false },
    });
    let groupScanJob = groupScanStart.structuredContent.job;
    const groupDeadline = Date.now() + 90_000;
    while (
      (groupScanJob.status === 'running' || groupScanJob.status === 'queued') &&
      Date.now() < groupDeadline
    ) {
      await new Promise((r) => setTimeout(r, 500));
      const poll = await client.callTool({
        name: 'app_get_scan_job',
        arguments: { jobId: groupScanJob.id },
      });
      groupScanJob = poll.structuredContent.job;
    }
    assert.equal(
      groupScanJob.status,
      'completed',
      `组合项目扫描必须完成，当前状态=${groupScanJob.status}，日志=${(groupScanJob.logs || []).join(' | ')}`,
    );

    for (const dir of [realSplitFe, realSplitBe]) {
      for (const polluted of ['AGENTS.md', 'CLAUDE.md', '.claude']) {
        const exists = await fs
          .access(path.join(dir, polluted))
          .then(() => true)
          .catch(() => false);
        assert.equal(exists, false, `组合扫描严禁在成员目录 ${dir} 生成 ${polluted}`);
      }
    }

    // 校验跨独立文件夹的接口自动配对与调用链
    const groupCatalog = await client.callTool({
      name: 'app_get_code_catalog',
      arguments: { repoPath: groupRef },
    });
    await verifySidebarRoutes(groupRef, groupCatalog.structuredContent);
    const pairedSplitFe = groupCatalog.structuredContent.routes.find(
      (r) => r.route === 'POST /api/orders/${id}/cancel' && r.handler.startsWith('web-fe/'),
    );
    assert.ok(
      pairedSplitFe && pairedSplitFe.pairedBackendRoute === 'POST /orders/{id}/cancel',
      '分开的前端与后端文件夹必须自动剥离前缀并完成跨仓接口配对',
    );

    const groupRouteGraph = await client.callTool({
      name: 'app_get_route_graph',
      arguments: { repoPath: groupRef, route: 'POST /api/orders/${id}/cancel' },
    });
    assert.ok(
      groupRouteGraph.structuredContent.nodes.some(
        (n) => n.label === 'OrderDetail.vue' && (n.filePath || '').startsWith('web-fe/'),
      ) &&
        groupRouteGraph.structuredContent.nodes.some(
          (n) => n.label === 'cancelSplitOrderApi' && (n.filePath || '').startsWith('web-fe/'),
        ) &&
        groupRouteGraph.structuredContent.nodes.some(
          (n) =>
            (n.filePath || '').startsWith('java-be/') &&
            (n.filePath || '').includes('SplitOrderController.java'),
        ),
      '跨仓接口路由图必须完整串联 web-fe/OrderDetail.vue -> cancelSplitOrderApi -> java-be/SplitOrderController.java',
    );

    // 校验跨仓符号搜索、单文件符号与调用链读取
    const groupSymSearch = await client.callTool({
      name: 'atlas_search_symbols',
      arguments: { repoPath: groupRef, query: 'cancelSplitOrder', includeTests: false },
    });
    const feSymHit = groupSymSearch.structuredContent.hits.find(
      (h) => h.name === 'cancelSplitOrderApi',
    );
    const beSymHit = groupSymSearch.structuredContent.hits.find(
      (h) => h.name === 'cancelSplitOrder',
    );
    assert.ok(
      feSymHit &&
        feSymHit.uid.startsWith('wsg:web-fe::') &&
        beSymHit &&
        beSymHit.uid.startsWith('wsg:java-be::'),
      'atlas_search_symbols 在组合项目下必须同时搜出两个文件夹的符号并带 wsg:<alias>:: 前缀',
    );

    const inspectGroupSym = await client.callTool({
      name: 'atlas_inspect_route',
      arguments: { repoPath: groupRef, sourceKind: 'symbol', target: feSymHit.uid, includeSnippets: true },
    });
    assert.ok(
      inspectGroupSym.structuredContent.graph.nodes.some(
        (n) => n.filePath === 'web-fe/src/api/orderApi.ts',
      ) && inspectGroupSym.structuredContent.snippets.length >= 1,
      'atlas_inspect_route 必须能凭 wsg: UID 读取组合内成员的调用图与源码片段',
    );

    // 分段查询需把带成员前缀的 UID 送回对应成员的图谱。
    const groupImpact = await client.callTool({
      name: 'app_get_symbol_impact',
      arguments: { repoPath: groupRef, uid: feSymHit.uid, name: feSymHit.name },
    });
    assert.equal(groupImpact.structuredContent.risk, inspectGroupSym.structuredContent.graph.summary.risk);
    assert.equal(groupImpact.structuredContent.impactedCount, inspectGroupSym.structuredContent.graph.summary.impactedCount);

    const groupFileSyms = await client.callTool({
      name: 'app_get_file_symbols',
      arguments: {
        repoPath: groupRef,
        filePath: 'web-fe/src/api/orderApi.ts',
        includeTests: false,
      },
    });
    assert.ok(
      groupFileSyms.structuredContent.hits.some(
        (h) => h.name === 'cancelSplitOrderApi' && h.filePath === 'web-fe/src/api/orderApi.ts',
      ),
      'app_get_file_symbols 必须返回带成员前缀的符号列表',
    );

    // 校验组合项目全仓侦察与跨仓业务路线精准标脏
    const groupOverview = await client.callTool({
      name: 'atlas_project_overview',
      arguments: { repoPath: groupRef },
    });
    assert.ok(
      groupOverview.structuredContent.members?.length === 2 &&
        groupOverview.structuredContent.subprojects.some((s) => s.dir === 'web-fe') &&
        groupOverview.structuredContent.subprojects.some((s) => s.dir === 'java-be') &&
        groupOverview.structuredContent.pairedRoutes.some(
          (p) => p.normalizedPath === '/orders/{param}/cancel',
        ) &&
        groupOverview.structuredContent.backgroundEntries.some(
          (b) => b.name === 'cleanupSplitOrders' && b.filePath.startsWith('java-be/'),
        ),
      'atlas_project_overview 必须返回组合成员、跨仓子项目、配对接口与后台任务暗线',
    );

    const groupFlowSave = await client.callTool({
      name: 'atlas_save_business_flow',
      arguments: {
        repoPath: groupRef,
        title: '跨仓取消订单',
        description: '串联 web-fe 与 java-be 取消订单',
        domainPath: ['交易', '订单'],
        sourceKind: 'route',
        sourceRef: 'POST /orders/{id}/cancel',
        steps: [
          {
            id: 'gs1',
            title: '前端触发取消接口',
            summary: '调用 cancelSplitOrderApi',
            codeRefs: [
              { symbolName: 'cancelSplitOrderApi', filePath: 'web-fe/src/api/orderApi.ts', line: 2 },
            ],
          },
          {
            id: 'gs2',
            title: '后端处理取消请求',
            summary: '执行 SplitOrderController.cancelSplitOrder',
            codeRefs: [
              {
                symbolName: 'cancelSplitOrder',
                filePath: 'java-be/src/main/java/com/split/SplitOrderController.java',
                line: 8,
              },
            ],
          },
        ],
      },
    });
    const groupFlowId = groupFlowSave.structuredContent.flow.id;

    // 修改前端成员文件，验证跨仓业务路线精准识别仅前端步骤 gs1 变更
    await fs.writeFile(
      path.join(realSplitFe, 'src', 'api', 'orderApi.ts'),
      [
        'import axios from "axios";',
        '// modified comment',
        'export function cancelSplitOrderApi(id: string) {',
        '  return axios.post(`/api/orders/${id}/cancel`);',
        '}',
      ].join('\n'),
      'utf8',
    );
    const groupStaleCheck = await client.callTool({
      name: 'atlas_list_business_flows',
      arguments: { repoPath: groupRef },
    });
    const staleGroupFlow = groupStaleCheck.structuredContent.flows.find((f) => f.id === groupFlowId);
    assert.ok(
      staleGroupFlow?.stale === true &&
        staleGroupFlow.changedFiles?.includes('web-fe/src/api/orderApi.ts') &&
        staleGroupFlow.changedStepIds?.includes('gs1') &&
        !staleGroupFlow.changedStepIds?.includes('gs2'),
      '组合业务路线修改某个成员源码后，必须精准标脏对应成员步骤',
    );

    await client.callTool({
      name: 'atlas_ack_business_flows',
      arguments: { repoPath: groupRef, flowIds: [groupFlowId] },
    });
    const groupCleanCheck = await client.callTool({
      name: 'atlas_list_business_flows',
      arguments: { repoPath: groupRef },
    });
    assert.equal(
      groupCleanCheck.structuredContent.flows.find((f) => f.id === groupFlowId)?.stale,
      false,
      '组合业务路线刷新指纹后必须恢复最新状态',
    );

    // 删除组合项目后，必须保留两个独立成员的 .gitnexus 索引目录
    const delGroupRes = await client.callTool({
      name: 'app_delete_workspace_group',
      arguments: { groupId: groupObj.id, deleteFlows: true },
    });
    assert.equal(delGroupRes.structuredContent.deleted, true);
    const feStillExists = await fs
      .stat(path.join(realSplitFe, '.gitnexus'))
      .then((s) => s.isDirectory())
      .catch(() => false);
    const beStillExists = await fs
      .stat(path.join(realSplitBe, '.gitnexus'))
      .then((s) => s.isDirectory())
      .catch(() => false);
    assert.ok(feStillExists && beStillExists, '解散组合项目绝不能删除成员文件夹自身的 .gitnexus 索引');

    console.log('✅ Dev Atlas 全链路端到端验证通过（文件编辑/冲突检测/图谱扫描/路由映射/业务路线/两档删除/多文件夹组合全部正常）！');
  } finally {
    await client.close().catch(() => undefined);
    await fs.rm(tempBase, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ Dev Atlas 校验失败:', err);
  process.exit(1);
});
