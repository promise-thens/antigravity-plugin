import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';

const INSTALL_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'dev-atlas');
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
      '      "/api": { target: "http://localhost:8080", changeOrigin: true }',
      '    }',
      '  }',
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
      'import { createOrderApi } from "@/api/orderApi";',
      'export default {',
      '  methods: {',
      '    handleSubmit() {',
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

  const client = new Client({ name: 'dev-atlas-verifier', version: '0.1.0' });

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
        html.includes('biz-mindmap-stage') &&
        html.includes('biz-read-pane'),
      '单文件 HTML 必须包含 CodeMirror、步骤视图、业务思维导图与纯阅读面板',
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
      'atlas_search_symbols',
      'atlas_inspect_route',
      'atlas_project_overview',
      'atlas_save_project_overview',
      'atlas_save_business_flow',
      'atlas_list_business_flows',
    ]) {
      const t = tools.find((item) => item.name === modelToolName);
      assert.ok(t, `必须存在模型可见工具 ${modelToolName}`);
      assert.equal(t._meta?.ui?.visibility, undefined, `${modelToolName} 不应隐藏于模型`);
    }

    const appTools = tools.filter((t) => t.name.startsWith('app_'));
    assert.equal(
      appTools.length,
      31,
      '12 个文件工作台工具 + 19 个图谱与业务树工具共计 31 个 app_* 内部工具',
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
    const catalogRes = await client.callTool({
      name: 'app_get_code_catalog',
      arguments: { repoPath: realWorkspaceA },
    });
    const feApiRoute = catalogRes.structuredContent.routes.find(
      (r) => r.route === 'POST /api/order/create',
    );
    assert.ok(feApiRoute && feApiRoute.fnName === 'createOrderApi', '必须提取前端 API 路由');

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
        ),
      'atlas_project_overview 必须准确识别前后端任意命名子目录与技术栈',
    );
    assert.ok(
      overviewSnap.structuredContent.pairedRoutes.some(
        (p) =>
          p.normalizedPath === '/orders/{param}/cancel' &&
          p.matchKind === 'suffix_prefix_stripped',
      ),
      'atlas_project_overview 必须返回剥离代理前缀后的跨端配对结果',
    );
    assert.ok(
      overviewSnap.structuredContent.backgroundEntries.some(
        (b) => b.name === 'closeExpiredOrders' && b.kind === 'cron' && b.framework === 'spring',
      ),
      'atlas_project_overview 必须捕获 @Scheduled 定时任务暗线',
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

    // 再保存两条共用 reserveInventory 且含待确认步骤的业务动作，验证双向反查与业务树导出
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

    const exportTreeRes = await client.callTool({
      name: 'app_export_business_tree_md',
      arguments: { repoPath: realWorkspaceA },
    });
    assert.ok(
      exportTreeRes.structuredContent.markdown.includes('订单交易与库存履约示例系统') &&
        exportTreeRes.structuredContent.markdown.includes('**交易**') &&
        exportTreeRes.structuredContent.markdown.includes('用户取消待付款订单') &&
        exportTreeRes.structuredContent.markdown.includes('待确认'),
      'app_export_business_tree_md 必须导出包含项目概览、业务逻辑树和待确认提示的 Markdown 手册',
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
    assert.equal(flowsLeft.structuredContent.flows.length, 2, '仅删索引必须保留所有业务路线');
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

    console.log('✅ Dev Atlas 全链路端到端验证通过（文件编辑/冲突检测/图谱扫描/路由映射/业务路线/两档删除全部正常）！');
  } finally {
    await client.close().catch(() => undefined);
    await fs.rm(tempBase, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ Dev Atlas 校验失败:', err);
  process.exit(1);
});
