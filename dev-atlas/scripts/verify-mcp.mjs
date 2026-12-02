import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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

/** 批量写入测试夹具源码文件（自动创建父目录） */
async function writeFixtureFiles(rootDir, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(rootDir, ...relPath.split('/'));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
}

/** 初始化临时 Git 仓库并生成首个提交 */
function initGitRepoWithCommit(cwd, message) {
  execFileSync('git', ['init'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd });
  execFileSync('git', ['add', '.'], { cwd });
  execFileSync('git', ['commit', '-m', message], { cwd, stdio: 'ignore' });
}

/** 触发项目后台扫描并轮询等待索引完成 */
async function waitForProjectScan(client, repoPath) {
  const scanStart = await client.callTool({
    name: 'app_scan_project',
    arguments: { repoPath, force: false },
  });
  let job = scanStart.structuredContent.job;
  const deadline = Date.now() + 90_000;
  while ((job.status === 'running' || job.status === 'queued') && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    const poll = await client.callTool({
      name: 'app_get_scan_job',
      arguments: { jobId: job.id },
    });
    job = poll.structuredContent.job;
  }
  assert.equal(
    job.status,
    'completed',
    `扫描必须成功完成，当前状态=${job.status}，日志=${(job.logs || []).join(' | ')}`,
  );
}

/**
 * 验证 Phase 3 P3-2（标脏去噪与局部指纹缓存）与 P3-3（Git 改动影响面雷达）：
 * 1. 顶部插空行提交 + 非锚定区间注释修改保持 stale: false；
 * 2. 锚定行区间内修改精准标黄 stale: true 并定位 changedStepIds；
 * 3. 无行号锚点与非 Git 仓库均保守标黄兜底；
 * 4. app_get_git_impact 在 working / last_commit 模式下完整反查符号、1~2 跳调用链、路由、功能与业务主线，并拦截非法 baseBranch。
 */
async function verifyPhase3DenoiseAndRadar(client, tempBase) {
  const padComments = (prefix, count) =>
    Array.from({ length: count }, (_, idx) => `// ${prefix}-${idx + 1}`);

  const buildCalcSource = ({
    topBlanks = 0,
    midLine77 = '// 无关中段注释：初始基线',
    midLine78 = '// 无关中段注释：工作区待改行',
    invoicePrefix = 'INV',
  } = {}) => {
    const lines = [
      '// 计费与发票核心计算模块', // 1
      'export const TAX_RATE = 0.06;', // 2
      ...Array.from({ length: topBlanks }, () => ''),
      ...padComments('top-pad', 17), // 3..19
      'export function computeDiscount(amount: number): number {', // 20 (s1 锚点行)
      '  if (amount <= 0) return 0;', // 21
      '  if (amount >= 1000) return Math.round(amount * 0.9);', // 22
      '  return amount;', // 23
      '}', // 24
      ...padComments('mid-upper', 52), // 25..76
      midLine77, // 77（位于 [10,60] 与 [115,165] 之间）
      midLine78, // 78（位于 [10,60] 与 [115,165] 之间）
      ...padComments('mid-lower', 46), // 79..124
      'export function finalizeInvoice(orderId: string, amount: number): string {', // 125 (s2 锚点行)
      '  const net = computeDiscount(amount);', // 126
      `  const prefix = '${invoicePrefix}';`, // 127（落在 [125,134] 与 [115,165] 内）
      '  const code = `${prefix}-${orderId}`;', // 128
      '  const summary = `${code}:${net}`;', // 129
      '  const normalized = summary.trim();', // 130
      '  const tag = normalized.toUpperCase();', // 131
      '  return tag;', // 132
      '}', // 133
      ...padComments('bottom-pad', 12), // 134..145
    ];
    return `${lines.join('\n')}\n`;
  };

  const p3Repo = path.join(tempBase, 'p3-radar-repo');
  await writeFixtureFiles(p3Repo, {
    'package.json': JSON.stringify({
      name: 'p3-radar-app',
      private: true,
      dependencies: { express: '^4.19.0' },
    }),
    'src/billing/calculator.ts': buildCalcSource(),
    'src/services/invoiceService.ts': [
      'import { finalizeInvoice } from "../billing/calculator.js";',
      'export function issueInvoice(orderId: string, amount: number): string {',
      '  return finalizeInvoice(orderId, amount);',
      '}',
    ].join('\n'),
    'src/routes/invoice.ts': [
      'import express from "express";',
      'import { issueInvoice } from "../services/invoiceService.js";',
      'const router = express.Router();',
      'export function createInvoiceHandler(req: { body?: { orderId?: string; amount?: number } }, res: { json: (v: unknown) => void }) {',
      '  const invoice = issueInvoice(req.body?.orderId || "ORD-1", req.body?.amount ?? 200);',
      '  res.json({ invoice });',
      '}',
      'router.post("/api/invoices", createInvoiceHandler);',
      'export default router;',
    ].join('\n'),
  });
  initGitRepoWithCommit(p3Repo, 'c1: init p3 radar repo');
  const realP3Repo = await fs.realpath(p3Repo);

  await waitForProjectScan(client, realP3Repo);

  // 保存包含顶部 s1（行 20）与底部 s2（行 125）的功能路线，以及一条无行号对比路线与一条业务主线
  const flowRes = await client.callTool({
    name: 'atlas_save_business_flow',
    arguments: {
      repoPath: realP3Repo,
      title: '发票计算与开具核验',
      description: '校验折扣计算与最终发票号生成链路',
      domainPath: ['财务', '开票'],
      actor: '财务人员',
      triggerKind: 'api',
      sourceKind: 'route',
      sourceRef: 'POST /api/invoices',
      steps: [
        {
          id: 's1',
          title: '计算订单折扣金额',
          summary: '调用 computeDiscount 计算折后金额',
          confidence: 'verified',
          codeRefs: [{ symbolName: 'computeDiscount', filePath: 'src/billing/calculator.ts', line: 20 }],
        },
        {
          id: 's2',
          title: '生成最终发票编号',
          summary: '调用 finalizeInvoice 汇总税后发票串',
          confidence: 'verified',
          codeRefs: [{ symbolName: 'finalizeInvoice', filePath: 'src/billing/calculator.ts', line: 125 }],
        },
      ],
    },
  });
  const anchoredFlowId = flowRes.structuredContent.flow.id;

  const noLineRes = await client.callTool({
    name: 'atlas_save_business_flow',
    arguments: {
      repoPath: realP3Repo,
      title: '无行号保守标脏对比路线',
      description: '缺省 line 时整文件任一变更应保守标黄兜底',
      domainPath: ['财务', '兜底验证'],
      sourceKind: 'symbol',
      sourceRef: 'computeDiscount',
      steps: [
        {
          id: 'nl-1',
          title: '无行号引用计算模块',
          summary: '仅记录文件路径与符号名，未记录行号',
          confidence: 'inferred',
          codeRefs: [{ symbolName: 'computeDiscount', filePath: 'src/billing/calculator.ts' }],
        },
      ],
    },
  });
  const noLineFlowId = noLineRes.structuredContent.flow.id;

  const journeyRes = await client.callTool({
    name: 'atlas_save_business_journey',
    arguments: {
      repoPath: realP3Repo,
      title: '订单开票业务主线',
      description: '串联计费开票功能卡与直挂源码节点',
      category: 'main_flow',
      entityName: '发票',
      lanes: [
        { id: 'l-api', label: '开票接口层', kind: 'backend' },
        { id: 'l-core', label: '计费内核', kind: 'data' },
      ],
      nodes: [
        {
          id: 'jn-invoice',
          laneId: 'l-api',
          title: '开票申请受理',
          summary: '关联开票功能卡片',
          nodeKind: 'action',
          linkedFlowIds: [anchoredFlowId],
        },
        {
          id: 'jn-direct',
          laneId: 'l-core',
          title: '发票编码落库准备',
          summary: '直挂 finalizeInvoice 源码锚点',
          nodeKind: 'end',
          codeRefs: [{ symbolName: 'finalizeInvoice', filePath: 'src/billing/calculator.ts', line: 125 }],
        },
      ],
      edges: [{ from: 'jn-invoice', to: 'jn-direct', kind: 'normal' }],
    },
  });
  const invoiceJourneyId = journeyRes.structuredContent.journey.id;

  const initialGet = await client.callTool({
    name: 'atlas_get_business_flow',
    arguments: { repoPath: realP3Repo, flowId: anchoredFlowId },
  });
  assert.equal(initialGet.structuredContent.flows[0]?.stale, false);
  assert.equal(
    Object.keys(initialGet.structuredContent.flows[0]?.refHashes || {}).length,
    2,
    'P3-2 保存带行号步骤时必须落盘 2 条局部指纹 refHashes',
  );

  // 场景 A1：顶部插入 2 个空行 + 修改两锚点之间无关注释后提交 c2（验证跨提交行偏移去噪）
  const calcAbs = path.join(realP3Repo, 'src', 'billing', 'calculator.ts');
  await fs.writeFile(
    calcAbs,
    buildCalcSource({
      topBlanks: 2,
      midLine77: '// 无关中段注释：跨提交已修改（不波及 s1/s2）',
    }),
    'utf8',
  );
  execFileSync('git', ['add', 'src/billing/calculator.ts'], { cwd: realP3Repo });
  execFileSync('git', ['commit', '-m', 'c2: insert top blanks and unrelated mid comment'], {
    cwd: realP3Repo,
    stdio: 'ignore',
  });

  const afterCommitList = await client.callTool({
    name: 'atlas_list_business_flows',
    arguments: { repoPath: realP3Repo },
  });
  const afterCommitGet = await client.callTool({
    name: 'atlas_get_business_flow',
    arguments: { repoPath: realP3Repo, flowId: anchoredFlowId },
  });
  const denoisedFlowA1 = afterCommitList.structuredContent.flows.find((f) => f.id === anchoredFlowId);
  const fallbackNoLine = afterCommitList.structuredContent.flows.find((f) => f.id === noLineFlowId);
  assert.equal(denoisedFlowA1?.stale, false, 'P3-2 场景 A1：顶部插空行与无关注释提交后 list 应保持 stale: false');
  assert.equal(
    afterCommitGet.structuredContent.flows[0]?.stale,
    false,
    'P3-2 场景 A1：get 单条精读也应保持 stale: false',
  );
  assert.equal(
    fallbackNoLine?.stale,
    true,
    'P3-2 场景 C：缺少行号的 codeRef 在文件哈希变更后必须保守标黄 stale: true',
  );

  // 场景 A2：工作区继续修改非锚定区间无关注释，并连续两次读取校验文件哈希缓存路径一致
  await fs.writeFile(
    calcAbs,
    buildCalcSource({
      topBlanks: 2,
      midLine77: '// 无关中段注释：跨提交已修改（不波及 s1/s2）',
      midLine78: '// 无关中段注释：工作区未提交修改（不波及 s1/s2）',
    }),
    'utf8',
  );
  const [workList1, workList2, workGet] = await Promise.all([
    client.callTool({ name: 'atlas_list_business_flows', arguments: { repoPath: realP3Repo } }),
    client.callTool({ name: 'atlas_list_business_flows', arguments: { repoPath: realP3Repo } }),
    client.callTool({ name: 'atlas_get_business_flow', arguments: { repoPath: realP3Repo, flowId: anchoredFlowId } }),
  ]);
  assert.equal(
    workList1.structuredContent.flows.find((f) => f.id === anchoredFlowId)?.stale,
    false,
    'P3-2 场景 A2：工作区非锚定区间改动必须去噪保持 stale: false',
  );
  assert.equal(
    workList2.structuredContent.flows.find((f) => f.id === anchoredFlowId)?.stale,
    false,
    'P3-2 连续读取命中哈希缓存结果必须一致',
  );
  assert.equal(workGet.structuredContent.flows[0]?.stale, false);

  // 场景 B：修改 s2（finalizeInvoice）锚定区间内的逻辑 → 准确标黄且 changedStepIds 仅含 s2
  await fs.writeFile(
    calcAbs,
    buildCalcSource({
      topBlanks: 2,
      midLine77: '// 无关中段注释：跨提交已修改（不波及 s1/s2）',
      midLine78: '// 无关中段注释：工作区未提交修改（不波及 s1/s2）',
      invoicePrefix: 'INV-V2',
    }),
    'utf8',
  );
  const impactedList = await client.callTool({
    name: 'atlas_list_business_flows',
    arguments: { repoPath: realP3Repo },
  });
  const impactedGet = await client.callTool({
    name: 'atlas_get_business_flow',
    arguments: { repoPath: realP3Repo, flowId: anchoredFlowId },
  });
  const impactedFlow = impactedList.structuredContent.flows.find((f) => f.id === anchoredFlowId);
  assert.equal(impactedFlow?.stale, true, 'P3-2 场景 B：修改锚定区间逻辑后必须准确标黄');
  assert.ok(impactedFlow?.changedFiles?.includes('src/billing/calculator.ts'));
  assert.deepEqual(
    impactedFlow?.changedStepIds,
    ['s2'],
    'P3-2 场景 B：changedStepIds 必须精准定位到受影响步骤 s2，不得误伤 s1',
  );
  assert.deepEqual(impactedGet.structuredContent.flows[0]?.changedStepIds, ['s2']);

  // 场景 C-2：非 Git 仓库改动无关行仍保守标黄兜底
  const nonGitRepo = path.join(tempBase, 'p3-nongit-repo');
  const buildHelperSource = (commentLine85) =>
    [
      ...padComments('ng-top', 14),
      'export function runHelper(x: number): number {', // 15
      '  return x + 1;',
      '}',
      ...padComments('ng-mid', 67),
      commentLine85, // 85（锚点窗口外）
      ...padComments('ng-end', 15),
    ].join('\n');
  await writeFixtureFiles(nonGitRepo, {
    'src/helper.ts': buildHelperSource('// non-git 初始注释'),
  });
  const realNonGitRepo = await fs.realpath(nonGitRepo);
  const ngFlowSave = await client.callTool({
    name: 'atlas_save_business_flow',
    arguments: {
      repoPath: realNonGitRepo,
      title: '非 Git 保守标脏验证',
      description: '无 Git diff 时只要文件指纹变化必须保守标黄',
      domainPath: ['兜底'],
      sourceKind: 'symbol',
      sourceRef: 'runHelper',
      steps: [
        {
          id: 'ng-1',
          title: '执行辅助计算',
          summary: '调用 runHelper',
          codeRefs: [{ symbolName: 'runHelper', filePath: 'src/helper.ts', line: 15 }],
        },
      ],
    },
  });
  await fs.writeFile(
    path.join(realNonGitRepo, 'src', 'helper.ts'),
    buildHelperSource('// non-git 窗口外修改注释'),
    'utf8',
  );
  const ngFlows = await client.callTool({
    name: 'atlas_list_business_flows',
    arguments: { repoPath: realNonGitRepo },
  });
  assert.equal(
    ngFlows.structuredContent.flows.find((f) => f.id === ngFlowSave.structuredContent.flow.id)?.stale,
    true,
    'P3-2 场景 C：非 Git 仓库文件变化必须保守标黄兜底',
  );

  // P3-3：验证 app_get_git_impact 工作区模式、last_commit 模式、非 Git 降级与防注入拦截
  const workingImpactRes = await client.callTool({
    name: 'app_get_git_impact',
    arguments: { repoPath: realP3Repo, mode: 'working' },
  });
  const wImpact = workingImpactRes.structuredContent;
  assert.equal(wImpact.isGitRepo, true);
  assert.equal(wImpact.mode, 'working');
  assert.ok(wImpact.summary.changedFiles >= 1);
  assert.ok(wImpact.summary.affectedSymbols >= 1);
  assert.ok(wImpact.summary.affectedRoutes >= 1);
  assert.ok(wImpact.summary.affectedFlows >= 1);
  assert.ok(wImpact.summary.affectedJourneys >= 1);

  const wCalcFile = wImpact.changedFiles.find((f) => f.filePath === 'src/billing/calculator.ts');
  assert.ok(
    wCalcFile && wCalcFile.status === 'modified' && wCalcFile.ranges.length >= 1,
    'P3-3 working 模式必须返回改动文件与精确行区间',
  );
  const wSym = wImpact.affectedSymbols.find((s) => s.name === 'finalizeInvoice');
  assert.ok(
    wSym &&
      wSym.callers.some((c) => c.name === 'issueInvoice' && c.hop === 1) &&
      wSym.callers.some((c) => c.name === 'createInvoiceHandler' && c.hop === 2),
    'P3-3 必须追踪到 finalizeInvoice 的 1 跳与 2 跳上游调用方',
  );
  assert.ok(
    wImpact.affectedRoutes.some(
      (r) => r.route === 'POST /api/invoices' && r.handler === 'src/routes/invoice.ts',
    ),
    'P3-3 必须反查到受上游调用链波及的路由 POST /api/invoices',
  );
  const wFlow = wImpact.affectedFlows.find((f) => f.flowId === anchoredFlowId);
  assert.ok(
    wFlow && wFlow.matchedStepIds.includes('s2'),
    'P3-3 必须反查到受波及功能路线及步骤 s2',
  );
  const wJourney = wImpact.affectedJourneys.find((j) => j.journeyId === invoiceJourneyId);
  assert.ok(
    wJourney &&
      wJourney.matchedNodeIds.includes('jn-invoice') &&
      wJourney.matchedNodeIds.includes('jn-direct'),
    'P3-3 必须冒泡到业务主线节点 jn-invoice 与 jn-direct',
  );

  // 提交 c3 后，验证 working 归零而 last_commit 准确命中 c3 影响面
  execFileSync('git', ['add', 'src/billing/calculator.ts'], { cwd: realP3Repo });
  execFileSync('git', ['commit', '-m', 'c3: update finalizeInvoice'], {
    cwd: realP3Repo,
    stdio: 'ignore',
  });

  const cleanWorkingImpact = await client.callTool({
    name: 'app_get_git_impact',
    arguments: { repoPath: realP3Repo, mode: 'working' },
  });
  assert.equal(cleanWorkingImpact.structuredContent.summary.changedFiles, 0, '提交后工作区改动数应归零');

  const lastCommitRes = await client.callTool({
    name: 'app_get_git_impact',
    arguments: { repoPath: realP3Repo, mode: 'last_commit' },
  });
  const lcImpact = lastCommitRes.structuredContent;
  assert.equal(lcImpact.isGitRepo, true);
  assert.equal(lcImpact.mode, 'last_commit');
  assert.ok(
    lcImpact.changedFiles.some((f) => f.filePath === 'src/billing/calculator.ts' && f.ranges.length >= 1),
    'P3-3 last_commit 必须返回 c3 改动文件与行区间',
  );
  assert.ok(lcImpact.affectedSymbols.some((s) => s.name === 'finalizeInvoice'));
  assert.ok(lcImpact.affectedRoutes.some((r) => r.route === 'POST /api/invoices'));
  assert.ok(lcImpact.affectedFlows.some((f) => f.flowId === anchoredFlowId));
  assert.ok(lcImpact.affectedJourneys.some((j) => j.journeyId === invoiceJourneyId));

  for (const unsafeRef of ['--upload-pack=touch /tmp/pwn', 'main..HEAD']) {
    const injectRes = await client.callTool({
      name: 'app_get_git_impact',
      arguments: { repoPath: realP3Repo, mode: 'base_branch', baseBranch: unsafeRef },
    });
    assert.equal(injectRes.isError, true, `P3-3 必须拦截非法 baseBranch 参数：${unsafeRef}`);
  }

  const nonGitImpact = await client.callTool({
    name: 'app_get_git_impact',
    arguments: { repoPath: realNonGitRepo, mode: 'working' },
  });
  assert.equal(nonGitImpact.structuredContent.isGitRepo, false);
  assert.equal(nonGitImpact.structuredContent.summary.changedFiles, 0);
  assert.ok((nonGitImpact.structuredContent.warnings || []).length >= 1);
}

/**
 * 验证 Phase 3 P3-4（多技术栈后端路由提取 + 高密度元数据嗅探）：
 * 覆盖 NestJS、Next.js App Router（含 Route Group）、Python FastAPI（含空路径装饰器）、Go Gin
 * 与 openapi.yaml / prisma/schema.prisma / src/router/index.ts / db/schema.sql 元数据文件，
 * 并同时校验单仓与 group:<id> 组合项目模式。
 */
async function verifyPhase3MultiStackAndMetadata(client, tempBase) {
  const buildFeFiles = (prefix = '') => {
    const p = prefix ? `${prefix}/` : '';
    return {
      [`${p}package.json`]: JSON.stringify({
        name: 'multi-web-fe',
        private: true,
        dependencies: { vue: '^3.5.0', axios: '^1.7.0' },
        devDependencies: { vite: '^6.0.0' },
      }),
      [`${p}vite.config.ts`]: [
        'export default {',
        '  server: {',
        '    proxy: {',
        '      "/api": { target: "http://localhost:8080", changeOrigin: true },',
        '      "/prod-api": { target: "http://localhost:3000", rewrite: (s) => s.replace(/^\\/prod-api/, "") }',
        '    }',
        '  }',
        '};',
      ].join('\n'),
      [`${p}src/router/index.ts`]: 'export const routes = [{ path: "/orders", name: "Orders" }];\n',
      [`${p}src/api/multiApi.ts`]: [
        'import axios from "axios";',
        'export function getNestOrder(id: string) { return axios.get(`/prod-api/orders/${id}`); }',
        'export function createNestOrder(data: unknown) { return axios.post("/prod-api/orders", data); }',
        'export function getNextMetric(id: string) { return axios.get(`/api/metrics/${id}`); }',
        'export function listFastApiOrders() { return axios.get("/api/v1/orders"); }',
        'export function createFastApiItem(data: unknown) { return axios.post("/api/v1/orders/items", data); }',
        'export function listGinAccounts() { return axios.get("/api/accounts"); }',
      ].join('\n'),
    };
  };

  const buildPolyglotBackendFiles = (prefix = '') => {
    const p = prefix ? `${prefix}/` : '';
    return {
      [`${p}nest-svc/package.json`]: JSON.stringify({
        name: 'nest-svc',
        private: true,
        dependencies: { '@nestjs/core': '^10.0.0', '@nestjs/schedule': '^4.0.0' },
      }),
      [`${p}nest-svc/src/orders.controller.ts`]: [
        'import { Controller, Get, Post } from "@nestjs/common";',
        'import { Cron } from "@nestjs/schedule";',
        '@Controller("orders")',
        'export class OrdersController {',
        '  @Get(":id")',
        '  getOrder() { return {}; }',
        '  @Post()',
        '  createOrder() { return {}; }',
        '  @Cron("0 */5 * * * *")',
        '  syncOrdersCron() {}',
        '}',
      ].join('\n'),
      [`${p}next-app/package.json`]: JSON.stringify({
        name: 'next-app',
        private: true,
        dependencies: { next: '^15.0.0', react: '^19.0.0' },
      }),
      [`${p}next-app/src/app/(dashboard)/api/metrics/[id]/route.ts`]: [
        'export async function GET() { return Response.json({ ok: true }); }',
        'export const POST = async () => Response.json({ ok: true });',
      ].join('\n'),
      [`${p}py-fastapi/requirements.txt`]: 'fastapi==0.115.0\nuvicorn==0.30.0\n',
      [`${p}py-fastapi/app/routers/orders.py`]: [
        'from fastapi import APIRouter',
        'router = APIRouter(prefix="/orders")',
        '',
        '@router.get("")',
        'async def list_orders():',
        '    return []',
        '',
        '@router.post("/items")',
        'async def create_order_item():',
        '    return {}',
      ].join('\n'),
      [`${p}py-fastapi/app/main.py`]: [
        'from fastapi import FastAPI',
        'from app.routers import orders',
        'app = FastAPI()',
        'app.include_router(orders.router, prefix="/api/v1")',
      ].join('\n'),
      [`${p}go-gin/go.mod`]: 'module demo/gogin\n\ngo 1.22\n\nrequire github.com/gin-gonic/gin v1.10.0\n',
      [`${p}go-gin/routes/account.go`]: [
        'package routes',
        'import "github.com/gin-gonic/gin"',
        'func listAccounts(c *gin.Context) {}',
        'func RegisterRoutes(r *gin.Engine) {',
        '  api := r.Group("/api")',
        '  api.GET("/accounts", listAccounts)',
        '}',
      ].join('\n'),
      [`${p}openapi.yaml`]: 'openapi: 3.0.3\ninfo:\n  title: Polyglot API\n  version: 1.0.0\n',
      [`${p}prisma/schema.prisma`]: 'model Order {\n  id Int @id\n}\n',
      [`${p}db/schema.sql`]: 'CREATE TABLE orders (id INT PRIMARY KEY);\n',
    };
  };

  // 断言多栈路由提取、前后端配对与元数据嗅探通用校验函数（兼容单仓与 group:<id> 前缀）
  const assertMultiStackAndMetadata = (catalog, overview, expectedFePrefix, expectedBePrefix) => {
    const fePrefix = expectedFePrefix ? `${expectedFePrefix}/` : '';
    const bePrefix = expectedBePrefix ? `${expectedBePrefix}/` : '';
    const routes = catalog.routes;

    assert.ok(
      routes.some(
        (r) =>
          r.framework === 'nestjs' &&
          r.route === 'GET /orders/:id' &&
          r.fnName === 'getOrder' &&
          r.handler === `${bePrefix}nest-svc/src/orders.controller.ts` &&
          (r.pairedFrontendApis || []).some((fe) => fe.route === 'GET /prod-api/orders/${id}'),
      ),
      'P3-4 必须提取 NestJS @Controller + @Get 路由并反向关联前端 API',
    );
    assert.ok(
      routes.some((r) => r.framework === 'nestjs' && r.route === 'POST /orders' && r.fnName === 'createOrder'),
      'P3-4 必须提取 NestJS @Post() 路由',
    );
    assert.ok(
      routes.some(
        (r) =>
          r.framework === 'nextjs' &&
          r.route === 'GET /api/metrics/{id}' &&
          r.fnName === 'GET' &&
          r.handler.startsWith(`${bePrefix}next-app/src/app/(dashboard)/api/metrics/`),
      ),
      'P3-4 必须提取 Next.js App Router 含 (dashboard) Route Group 的 GET 路由',
    );
    assert.ok(
      routes.some(
        (r) =>
          r.framework === 'fastapi' &&
          r.route === 'GET /api/v1/orders' &&
          r.fnName === 'list_orders' &&
          r.handler === `${bePrefix}py-fastapi/app/routers/orders.py`,
      ) &&
        routes.some(
          (r) =>
            r.framework === 'fastapi' &&
            r.route === 'POST /api/v1/orders/items' &&
            r.fnName === 'create_order_item',
        ),
      'P3-4 必须提取 Python FastAPI APIRouter + include_router + @router.get("") 与 @router.post("/items")',
    );
    assert.ok(
      routes.some(
        (r) =>
          r.framework === 'gin' &&
          r.route === 'GET /api/accounts' &&
          r.fnName === 'listAccounts' &&
          r.handler === `${bePrefix}go-gin/routes/account.go`,
      ),
      'P3-4 必须提取 Go Gin r.Group("/api") + .GET 路由',
    );

    assert.ok(
      overview.pairedRoutes.some((p) => p.backend?.framework === 'nestjs' && p.normalizedPath === '/orders/{param}') &&
        overview.pairedRoutes.some((p) => p.backend?.framework === 'nextjs' && p.normalizedPath === '/api/metrics/{param}') &&
        overview.pairedRoutes.some((p) => p.backend?.framework === 'fastapi' && p.normalizedPath === '/api/v1/orders') &&
        overview.pairedRoutes.some((p) => p.backend?.framework === 'fastapi' && p.normalizedPath === '/api/v1/orders/items') &&
        overview.pairedRoutes.some((p) => p.backend?.framework === 'gin' && p.normalizedPath === '/api/accounts'),
      'P3-4 atlas_project_overview 必须完成 4 类后端栈与前端 API 的跨端配对',
    );
    assert.ok(
      overview.backgroundEntries.some(
        (b) => b.framework === 'nestjs' && b.kind === 'cron' && b.name === 'syncOrdersCron',
      ),
      'P3-4 必须捕获 NestJS @Cron 后台任务',
    );

    const meta = overview.metadataFiles || [];
    assert.ok(
      meta.some((m) => m.path === `${fePrefix}src/router/index.ts` && m.kind === 'router') &&
        meta.some((m) => m.path === `${bePrefix}openapi.yaml` && m.kind === 'openapi') &&
        meta.some((m) => m.path === `${bePrefix}prisma/schema.prisma` && m.kind === 'schema') &&
        meta.some((m) => m.path === `${bePrefix}db/schema.sql` && m.kind === 'sql'),
      `P3-4 metadataFiles 必须准确嗅探 router/openapi/schema/sql 路径，实际返回=${JSON.stringify(meta)}`,
    );
  };

  // A. 单仓多技术栈验证
  const multiSingleRepo = path.join(tempBase, 'p3-multistack-single');
  await writeFixtureFiles(multiSingleRepo, {
    ...buildFeFiles('web-fe'),
    ...buildPolyglotBackendFiles(),
  });
  const realMultiSingle = await fs.realpath(multiSingleRepo);

  const singleCatalog = await client.callTool({
    name: 'app_get_code_catalog',
    arguments: { repoPath: realMultiSingle },
  });
  const singleOverview = await client.callTool({
    name: 'atlas_project_overview',
    arguments: { repoPath: realMultiSingle },
  });
  assertMultiStackAndMetadata(
    singleCatalog.structuredContent,
    singleOverview.structuredContent,
    'web-fe',
    '',
  );
  assert.ok(
    singleOverview.structuredContent.subprojects.some(
      (s) => s.dir === 'next-app' && s.role === 'fullstack',
    ) &&
      singleOverview.structuredContent.subprojects.some(
        (s) => s.dir === 'py-fastapi' && s.frameworks.includes('Python FastAPI'),
      ) &&
      singleOverview.structuredContent.subprojects.some(
        (s) => s.dir === 'go-gin' && s.frameworks.includes('Go Gin'),
      ) &&
      singleOverview.structuredContent.subprojects.some(
        (s) => s.dir === 'nest-svc' && s.frameworks.includes('NestJS'),
      ),
    'P3-4 subprojects 必须识别 NestJS、Next.js fullstack、FastAPI 与 Go Gin',
  );

  // includeRouteDetails=false 时也必须保留 metadataFiles 清单
  const singleCompactOverview = await client.callTool({
    name: 'atlas_project_overview',
    arguments: { repoPath: realMultiSingle, includeRouteDetails: false },
  });
  assert.ok(
    (singleCompactOverview.structuredContent.metadataFiles || []).some(
      (m) => m.path === 'openapi.yaml' && m.kind === 'openapi',
    ),
    'P3-4 includeRouteDetails=false 时仍须保留 metadataFiles 清单',
  );

  // B. 多文件夹组合项目（group:<id>）多栈与元数据前缀验证
  const groupFeDir = path.join(tempBase, 'p3-group-fe');
  const groupBeDir = path.join(tempBase, 'p3-group-be');
  await writeFixtureFiles(groupFeDir, buildFeFiles());
  await writeFixtureFiles(groupBeDir, buildPolyglotBackendFiles());
  const realGroupFe = await fs.realpath(groupFeDir);
  const realGroupBe = await fs.realpath(groupBeDir);

  const savePolyGroup = await client.callTool({
    name: 'app_save_workspace_group',
    arguments: {
      name: 'P3 多栈分仓组合',
      folders: [
        { path: realGroupFe, alias: 'fe-portal' },
        { path: realGroupBe, alias: 'polyglot-be' },
      ],
    },
  });
  const polyGroupId = savePolyGroup.structuredContent.group.id;
  const polyGroupRef = `group:${polyGroupId}`;

  try {
    const groupCatalog = await client.callTool({
      name: 'app_get_code_catalog',
      arguments: { repoPath: polyGroupRef },
    });
    const groupOverview = await client.callTool({
      name: 'atlas_project_overview',
      arguments: { repoPath: polyGroupRef },
    });
    assertMultiStackAndMetadata(
      groupCatalog.structuredContent,
      groupOverview.structuredContent,
      'fe-portal',
      'polyglot-be',
    );
  } finally {
    await client.callTool({
      name: 'app_delete_workspace_group',
      arguments: { groupId: polyGroupId, deleteFlows: true },
    });
  }
}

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
  const sharedDir = path.join(tempBase, 'shared-atlas');
  const gitnexusHome = path.join(tempBase, 'gitnexus-home');
  const workspaceA = path.join(tempBase, 'sample-order-app');
  const workspaceB = path.join(tempBase, 'other-workspace');

  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(sharedDir, { recursive: true });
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
      DEV_ATLAS_SHARED_DIR: sharedDir,
    },
  });

  const client = new Client({ name: 'dev-atlas-verifier', version: '1.0.0' });

  try {
    await client.connect(transport);

    // 2. 校验服务端版本号、capabilities、单文件 HTML 与 CSP 合规性
    assert.equal(client.getServerVersion()?.version, '1.7.0', 'MCP Server 版本号必须同步为 1.7.0');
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
        html.includes('btn-biz-expand-level') &&
        html.includes('biz-level-popover') &&
        html.includes('biz-read-pane') &&
        html.includes('modal-workspace-group') &&
        html.includes('btn-new-workspace-group') &&
        html.includes('btn-pick-native-folders') &&
        html.includes('group-selected-folders') &&
        html.includes('atlas-context-menu') &&
        html.includes('atlas-ctx-deepen') &&
        html.includes('biz-coverage-bar') &&
        html.includes('btn-biz-deepen-next') &&
        html.includes('断点续挖') &&
        html.includes('data-action="research-default"') &&
        html.includes('data-research-angle="trace"') &&
        html.includes('研究此线') &&
        html.includes('功能路线') &&
        html.includes('业务路线') &&
        html.includes('data-tab="feature"') &&
        html.includes('data-tab="business"') &&
        html.includes('journey-swimlane-stage') &&
        html.includes('btn-journey-flow-h') &&
        html.includes('btn-journey-flow-v') &&
        html.includes('modal-journey-meta'),
      '单文件 HTML 必须包含 CodeMirror、步骤视图、四大工作台 Tab（含功能路线与业务路线）、整体流程/泳道图舞台、路线新建弹窗及节点右键 AI 研究菜单',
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

    const expectedModelTools = [
      'open_dev_atlas',
      'atlas_list_workspaces',
      'atlas_search_symbols',
      'atlas_inspect_route',
      'atlas_project_overview',
      'atlas_save_project_overview',
      'atlas_save_business_flow',
      'atlas_save_business_flows',
      'atlas_get_module_workpack',
      'atlas_save_business_outlines',
      'atlas_list_business_flows',
      'atlas_get_business_flow',
      'atlas_ack_business_flows',
      'atlas_list_business_journeys',
      'atlas_get_business_journey',
      'atlas_save_business_journey',
      'atlas_save_business_journeys',
      'atlas_ack_business_journeys',
    ];
    for (const modelToolName of expectedModelTools) {
      const t = tools.find((item) => item.name === modelToolName);
      assert.ok(t, `必须存在模型可见工具 ${modelToolName}`);
      assert.equal(t._meta?.ui?.visibility, undefined, `${modelToolName} 不应隐藏于模型`);
    }
    const actualModelTools = tools.filter((t) => !t.name.startsWith('app_')).map((t) => t.name).sort();
    assert.deepEqual(
      actualModelTools,
      [...expectedModelTools].sort(),
      '模型可见工具列表必须与预期清单完全一致，避免 app 内部工具意外暴露',
    );

    const appTools = tools.filter((t) => t.name.startsWith('app_'));
    assert.equal(
      appTools.length,
      44,
      '9 个文件与导出工作台工具 + 9 个代码图谱与 Git 影响面工具 + 13 个功能/业务路线工具 + 13 个工作区与扫描管理工具共计 44 个 app_* 内部工具',
    );
    assert.ok(
      appTools.some((t) => t.name === 'app_get_git_impact'),
      'app_* 工具清单必须包含 P3-3 新增的 app_get_git_impact',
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
      searchContentRes.structuredContent.hits.some(
        (h) => h.relPath === 'src/order.ts' && h.line === 8 && (h.excerpt || '').includes('reserveInventory'),
      ) &&
        searchContentRes.structuredContent.hits.some(
          (h) => h.relPath === 'src/inventory.ts' && h.line === 6 && (h.excerpt || '').includes('reserveInventory'),
        ),
      'P1-1 全文内容搜索必须命中 src/order.ts 与 src/inventory.ts 并返回准确行号与摘要',
    );

    // 验证 P1-1 符号链接逃逸拦截：指向工作区外的软链文件绝不可被搜索或读取
    const outsideSecretPath = path.join(realWorkspaceB, 'outside-secret.txt');
    const escapedLinkPath = path.join(realWorkspaceA, 'escaped-secret-link.txt');
    await fs.writeFile(outsideSecretPath, 'OUTSIDE_ESCAPE_SECRET_TOKEN_P1\n', 'utf8');
    await fs.symlink(outsideSecretPath, escapedLinkPath);
    try {
      const escapedSearchRes = await client.callTool({
        name: 'app_search_files',
        arguments: { rootPath: realWorkspaceA, query: 'OUTSIDE_ESCAPE_SECRET_TOKEN_P1', mode: 'content' },
      });
      assert.equal(
        escapedSearchRes.structuredContent.hits.length,
        0,
        'P1-1 全文搜索必须拦截指向根目录之外的符号链接',
      );
      const escapedReadRes = await client.callTool({
        name: 'app_read_file',
        arguments: { rootPath: realWorkspaceA, relPath: 'escaped-secret-link.txt' },
      });
      assert.equal(escapedReadRes.isError, true, '读取指向工作区外的符号链接必须报错拦截');
    } finally {
      await fs.rm(escapedLinkPath, { force: true });
    }

    const searchInvalidRoot = await client.callTool({
      name: 'app_search_files',
      arguments: { rootPath: path.join(tempBase, 'nonexistent-root-dir'), query: 'order', mode: 'content' },
    });
    assert.equal(searchInvalidRoot.isError, true, '不存在的根目录搜索必须返回错误');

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

    // 5.1 验证 P2-2 画布导出资产安全落盘（单仓 SVG/PNG 保存、默认 docs/exports/ 路径与越界/非法后缀拦截）
    const sampleSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><rect width="120" height="60" fill="#fff"/></svg>';
    const saveSvgRes = await client.callTool({
      name: 'app_save_exported_asset',
      arguments: {
        rootPath: realWorkspaceA,
        format: 'svg',
        content: sampleSvg,
        destination: 'workspace',
        fileName: 'order-mindmap.svg',
      },
    });
    assert.equal(saveSvgRes.structuredContent.relPath, 'docs/exports/order-mindmap.svg');
    assert.equal(saveSvgRes.structuredContent.format, 'svg');
    assert.equal(
      await fs.readFile(saveSvgRes.structuredContent.absPath, 'utf8'),
      sampleSvg,
      'P2-2 保存的 SVG 文件内容必须与输入一致',
    );

    // 1x1 透明 PNG Base64 夹具（带 data:image/png;base64, 前缀，校验前缀剥离与二进制落盘）
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const savePngRes = await client.callTool({
      name: 'app_save_exported_asset',
      arguments: {
        rootPath: realWorkspaceA,
        format: 'png',
        content: `data:image/png;base64,${pngBase64}`,
        destination: 'workspace',
        relPath: 'docs/exports/custom-flow.png',
      },
    });
    assert.equal(savePngRes.structuredContent.relPath, 'docs/exports/custom-flow.png');
    assert.equal(savePngRes.structuredContent.format, 'png');
    const savedPngBytes = await fs.readFile(savePngRes.structuredContent.absPath);
    assert.deepEqual(savedPngBytes.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'P2-2 必须写入有效 PNG 二进制头');

    for (const badExport of [
      { rootPath: realWorkspaceA, format: 'svg', content: sampleSvg, destination: 'workspace', relPath: '../../outside.svg' },
      { rootPath: realWorkspaceA, format: 'svg', content: sampleSvg, destination: 'workspace', relPath: '/tmp/abs-outside.svg' },
      { rootPath: realWorkspaceA, format: 'svg', content: sampleSvg, destination: 'workspace', relPath: 'docs/exports/evil.html' },
      { rootPath: realWorkspaceA, format: 'svg', content: sampleSvg, destination: 'workspace', relPath: 'docs/exports/mismatch.png' },
      { rootPath: realWorkspaceA, format: 'png', content: 'not_valid_base64!!!', destination: 'workspace', relPath: 'docs/exports/bad.png' },
    ]) {
      const badRes = await client.callTool({ name: 'app_save_exported_asset', arguments: badExport });
      assert.equal(badRes.isError, true, `P2-2 必须拦截非法导出请求：${JSON.stringify(badExport.relPath || badExport.format)}`);
    }
    await fs.rm(path.join(realWorkspaceA, 'docs'), { recursive: true, force: true });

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
    assert.ok(
      overviewSnap.structuredContent.inventoryStats &&
        overviewSnap.structuredContent.inventoryStats.totalUniqueEntries >= 5 &&
        Array.isArray(overviewSnap.structuredContent.moduleBuckets) &&
        overviewSnap.structuredContent.moduleBuckets.some((b) => b.moduleKey === 'report') &&
        overviewSnap.structuredContent.moduleBuckets.some((b) => b.moduleKey.startsWith('background/')) &&
        overviewSnap.structuredContent.frontendPages?.some(
          (g) => g.dir === 'src/views' && g.files.includes('OrderPage.vue'),
        ),
      'atlas_project_overview 必须返回全量 moduleBuckets、inventoryStats 与 frontendPages 页面目录',
    );

    const overviewSummaryOnly = await client.callTool({
      name: 'atlas_project_overview',
      arguments: { repoPath: realWorkspaceA, includeRouteDetails: false },
    });
    assert.equal(overviewSummaryOnly.structuredContent.pairedRoutes.length, 0);
    assert.equal(overviewSummaryOnly.structuredContent.backgroundEntries.length, 0);
    assert.equal(overviewSummaryOnly.structuredContent.inventoryStats.truncated, false);
    assert.deepEqual(
      overviewSummaryOnly.structuredContent.moduleBuckets,
      overviewSnap.structuredContent.moduleBuckets,
      'includeRouteDetails: false 时仍必须保留完整 moduleBuckets 账本',
    );

    const overviewModuleFiltered = await client.callTool({
      name: 'atlas_project_overview',
      arguments: { repoPath: realWorkspaceA, moduleFilter: 'report' },
    });
    assert.equal(overviewModuleFiltered.structuredContent.appliedModuleFilter, 'report');
    assert.ok(
      overviewModuleFiltered.structuredContent.pairedRoutes.length >= 1 &&
        overviewModuleFiltered.structuredContent.pairedRoutes.every(
          (p) =>
            p.normalizedPath.includes('report') ||
            p.backend?.filePath?.toLowerCase().includes('report'),
        ),
      'atlas_project_overview 传入 moduleFilter 时必须仅返回命中的模块明细',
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

    // 验证两阶段骨架批量登记（atlas_save_business_outlines）、已深挖路线保护与原 id 升级闭环
    const emptyDetailedReject = await client.callTool({
      name: 'atlas_save_business_flow',
      arguments: {
        repoPath: realWorkspaceA,
        title: '空步骤深挖拦截校验',
        description: '验证默认 detailed 模式不允许空 steps',
        sourceKind: 'route',
        sourceRef: 'GET /invalid',
        steps: [],
      },
    });
    assert.equal(
      emptyDetailedReject.isError,
      true,
      'atlas_save_business_flow 在默认 detailed 模式下必须拒绝空 steps',
    );

    const saveOutlinesRes = await client.callTool({
      name: 'atlas_save_business_outlines',
      arguments: {
        repoPath: realWorkspaceA,
        flows: [
          {
            title: '提交订单与库存预占',
            description: '尝试用同名骨架覆盖已深挖路线，必须被跳过保护',
            domainPath: ['交易', '订单'],
            sourceKind: 'symbol',
            sourceRef: 'submitOrder',
          },
          {
            title: '超时未支付订单自动关闭',
            description: '定时扫描超时未支付订单并释放预占库存',
            domainPath: ['交易', '定时任务'],
            actor: '定时任务',
            triggerKind: 'cron',
            entryLabel: 'OrderController.closeExpiredOrders',
            sourceKind: 'symbol',
            sourceRef: 'closeExpiredOrders',
            entryRefs: [
              {
                symbolName: 'closeExpiredOrders',
                filePath: 'java-serve/src/main/java/com/demo/OrderController.java',
                line: 14,
              },
            ],
          },
          {
            title: '支付退款申请',
            description: '发起支付单退款并更新状态',
            domainPath: ['支付', '退款'],
            actor: '财务',
            triggerKind: 'ui_action',
            entryLabel: '退款弹窗 → 确认退款',
            sourceKind: 'route',
            sourceRef: 'POST /payments/{id}/refund',
            entryRefs: [
              {
                symbolName: 'refundPayment',
                filePath: 'node-serve/src/routes/payment.js',
                line: 3,
              },
            ],
          },
        ],
      },
    });
    assert.equal(saveOutlinesRes.structuredContent.created.length, 2);
    assert.equal(saveOutlinesRes.structuredContent.skippedDetailed.length, 1);
    assert.equal(saveOutlinesRes.structuredContent.stats.total, 5);
    assert.equal(saveOutlinesRes.structuredContent.stats.detailed, 3);
    assert.equal(saveOutlinesRes.structuredContent.stats.outline, 2);

    // 重复提交同一批骨架应走原地更新而不产生重复数据
    const repeatOutlinesRes = await client.callTool({
      name: 'atlas_save_business_outlines',
      arguments: {
        repoPath: realWorkspaceA,
        flows: [
          {
            title: '支付退款申请',
            description: '发起支付单退款并更新退款状态',
            domainPath: ['支付', '退款'],
            actor: '财务',
            triggerKind: 'ui_action',
            sourceKind: 'route',
            sourceRef: 'POST /payments/{id}/refund',
          },
        ],
      },
    });
    assert.equal(repeatOutlinesRes.structuredContent.created.length, 0);
    assert.equal(repeatOutlinesRes.structuredContent.updated.length, 1);

    // 验证 compact=true 轻量摘要列表与按域自动领取模块工作包（atlas_get_module_workpack）
    const compactListRes = await client.callTool({
      name: 'atlas_list_business_flows',
      arguments: { repoPath: realWorkspaceA, compact: true },
    });
    assert.equal(compactListRes.structuredContent.flows.length, 5);
    assert.deepEqual(compactListRes.structuredContent.stats, {
      total: 5,
      detailed: 3,
      outline: 2,
      stale: 1,
    });
    for (const compactItem of compactListRes.structuredContent.flows) {
      assert.equal('steps' in compactItem, false, 'compact 模式严禁返回 steps 明细');
      assert.equal('edges' in compactItem, false, 'compact 模式严禁返回 edges 明细');
      assert.equal('fileHashes' in compactItem, false, 'compact 模式严禁返回 fileHashes');
      assert.equal(typeof compactItem.stepCount, 'number');
      assert.equal(typeof compactItem.detailLevel, 'string');
      assert.equal(typeof compactItem.stale, 'boolean');
    }

    const autoWorkpackRes = await client.callTool({
      name: 'atlas_get_module_workpack',
      arguments: { repoPath: realWorkspaceA },
    });
    assert.ok(autoWorkpackRes.structuredContent.selectedDomain, '省略 domain 时应自动选中一个待挖域');
    assert.equal(autoWorkpackRes.structuredContent.pendingDomains.length, 2);
    assert.ok(autoWorkpackRes.structuredContent.flows.length >= 1);
    assert.ok(autoWorkpackRes.structuredContent.clusteredFiles.length >= 1);
    assert.equal(
      autoWorkpackRes.structuredContent.overview?.summary,
      '订单交易与库存履约示例系统',
      '模块工作包应附带精简项目业务概览',
    );

    const payWorkpackRes = await client.callTool({
      name: 'atlas_get_module_workpack',
      arguments: { repoPath: realWorkspaceA, domain: '支付' },
    });
    assert.equal(payWorkpackRes.structuredContent.selectedDomain, '支付');
    assert.equal(payWorkpackRes.structuredContent.flows.length, 1);
    assert.ok(
      payWorkpackRes.structuredContent.clusteredFiles.some(
        (c) => c.filePath === 'node-serve/src/routes/payment.js',
      ),
      '支付模块工作包应按源码文件聚类返回 payment.js',
    );

    const outlineFilteredList = await client.callTool({
      name: 'atlas_list_business_flows',
      arguments: { repoPath: realWorkspaceA, domain: '支付', detailLevel: 'outline' },
    });
    assert.equal(outlineFilteredList.structuredContent.flows.length, 1);
    assert.equal(outlineFilteredList.structuredContent.flows[0].detailLevel, 'outline');
    assert.deepEqual(outlineFilteredList.structuredContent.stats, {
      total: 5,
      detailed: 3,
      outline: 2,
      stale: 1,
    });
    const refundOutlineId = outlineFilteredList.structuredContent.flows[0].id;

    // 携带骨架原 id 补齐源码步骤，自动升级为 detailed
    const upgradeOutlineRes = await client.callTool({
      name: 'atlas_save_business_flow',
      arguments: {
        id: refundOutlineId,
        repoPath: realWorkspaceA,
        title: '支付退款申请',
        description: '发起支付单退款并更新状态',
        domainPath: ['支付', '退款'],
        actor: '财务',
        triggerKind: 'ui_action',
        sourceKind: 'route',
        sourceRef: 'POST /payments/{id}/refund',
        steps: [
          {
            id: 'rf1',
            title: '执行退款路由处理',
            summary: 'Express 退款端点校验支付单并返回退款确认状态',
            lane: '接口层',
            confidence: 'verified',
            codeRefs: [
              {
                symbolName: 'refundPayment',
                filePath: 'node-serve/src/routes/payment.js',
                line: 3,
              },
            ],
          },
        ],
      },
    });
    assert.equal(upgradeOutlineRes.structuredContent.flow.id, refundOutlineId);
    assert.equal(upgradeOutlineRes.structuredContent.flow.detailLevel, 'detailed');
    assert.equal(upgradeOutlineRes.structuredContent.progress.detailed, 4);
    assert.equal(upgradeOutlineRes.structuredContent.progress.outline, 1);
    assert.ok(
      upgradeOutlineRes.content[0]?.text.includes('已深挖 4 / 共 5 条'),
      '升级保存返回文本必须汇报当前全仓深挖进度',
    );

    const treeWithOutlineMd = await client.callTool({
      name: 'app_export_business_tree_md',
      arguments: { repoPath: realWorkspaceA },
    });
    assert.ok(
      treeWithOutlineMd.structuredContent.markdown.includes('已深挖 4 条，待深挖 1 条') &&
        treeWithOutlineMd.structuredContent.markdown.includes('[待深挖骨架]'),
      '整仓导出的业务树文档必须体现已深挖/待深挖统计与待深挖骨架标记',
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
    assert.equal(flowsLeft.structuredContent.flows.length, 5, '仅删索引必须保留所有业务路线（含骨架）');
    assert.equal(
      flowsLeft.structuredContent.overview?.summary,
      '订单交易与库存履约示例系统',
      '仅删索引必须保留项目业务概览',
    );

    // 验证批量深挖保存（atlas_save_business_flows）参数校验、骨架原地升级与跨进程文件锁并发安全性
    const batchEmptyStepsReject = await client.callTool({
      name: 'atlas_save_business_flows',
      arguments: {
        repoPath: realWorkspaceA,
        flows: [
          {
            title: '空步骤批量校验拦截',
            description: '验证批量接口同样拒绝空 steps 的 detailed 路线',
            sourceKind: 'route',
            sourceRef: 'GET /invalid-batch',
            steps: [],
          },
        ],
      },
    });
    assert.equal(batchEmptyStepsReject.isError, true, 'atlas_save_business_flows 必须拒绝空 steps');

    const tradeWorkpackRes = await client.callTool({
      name: 'atlas_get_module_workpack',
      arguments: { repoPath: realWorkspaceA, domain: '交易' },
    });
    const cronOutline = tradeWorkpackRes.structuredContent.flows.find(
      (f) => f.title === '超时未支付订单自动关闭',
    );
    assert.ok(cronOutline, '交易域工作包应包含残留待挖骨架「超时未支付订单自动关闭」');

    const batchSaveRes = await client.callTool({
      name: 'atlas_save_business_flows',
      arguments: {
        repoPath: realWorkspaceA,
        flows: [
          {
            id: cronOutline.id,
            title: '超时未支付订单自动关闭',
            description: '每 5 分钟定时扫描超时未支付订单并释放库存',
            domainPath: ['交易', '定时任务'],
            actor: '定时任务',
            triggerKind: 'cron',
            sourceKind: 'symbol',
            sourceRef: 'closeExpiredOrders',
            steps: [
              {
                id: 'c1',
                title: '定时关单扫描处理',
                summary: 'OrderController.closeExpiredOrders 扫描超期未支付订单并关单',
                lane: '定时任务',
                confidence: 'verified',
                codeRefs: [
                  {
                    symbolName: 'closeExpiredOrders',
                    filePath: 'java-serve/src/main/java/com/demo/OrderController.java',
                    line: 14,
                  },
                ],
              },
            ],
          },
          {
            title: '订单批量对账导出',
            description: '新增一条批量保存路线并验证极简回执不含 steps',
            domainPath: ['交易', '订单'],
            actor: '财务',
            triggerKind: 'ui_action',
            sourceKind: 'route',
            sourceRef: 'GET /orders/export',
            steps: [
              {
                id: 'e1',
                title: '查询并导出订单流水',
                summary: '按订单状态过滤查询并导出结果',
                lane: '后端服务',
                confidence: 'inferred',
                codeRefs: [
                  {
                    symbolName: 'OrderController',
                    filePath: 'java-serve/src/main/java/com/demo/OrderController.java',
                    line: 7,
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    assert.equal(batchSaveRes.structuredContent.saved.length, 2);
    assert.equal(batchSaveRes.structuredContent.saved[0].upgradedFromOutline, true);
    assert.equal('steps' in batchSaveRes.structuredContent.saved[0], false, '批量保存回执不得回显 steps');
    assert.equal(batchSaveRes.structuredContent.stats.outline, 0);
    assert.equal(batchSaveRes.structuredContent.remainingDomains.length, 0);

    // 启动第二个独立 MCP 进程连接同一 dataDir 与 sharedDir，验证双进程并发写锁零丢弃且无锁残留
    const transport2 = new StdioClientTransport({
      command: 'bash',
      args: [INSTALL_BIN, `--data-dir=${dataDir}`],
      cwd: INSTALL_DIR,
      env: {
        ...process.env,
        GITNEXUS_HOME: gitnexusHome,
        PLUGIN_DATA: dataDir,
        DEV_ATLAS_SHARED_DIR: sharedDir,
      },
    });
    const client2 = new Client({ name: 'dev-atlas-verifier-2', version: '1.0.0' });
    const buildConcurrentFlow = (tag) => ({
      title: `并发锁压测-${tag}`,
      description: `验证跨进程并发保存不丢失 ${tag}`,
      domainPath: ['并发测试'],
      sourceKind: 'route',
      sourceRef: `POST /concurrent/${tag}`,
      steps: [
        {
          id: `s-${tag}`,
          title: `处理 ${tag}`,
          summary: `执行并发测试路线 ${tag}`,
          confidence: 'verified',
          codeRefs: [
            {
              symbolName: 'submitOrder',
              filePath: 'src/order.ts',
              line: 10,
            },
          ],
        },
      ],
    });
    try {
      await client2.connect(transport2);
      const concurrentCalls = [
        ...['procA-1', 'procA-2', 'procA-3'].map((tag) =>
          client.callTool({
            name: 'atlas_save_business_flows',
            arguments: { repoPath: realWorkspaceA, flows: [buildConcurrentFlow(tag)] },
          }),
        ),
        ...['procB-1', 'procB-2', 'procB-3'].map((tag) =>
          client2.callTool({
            name: 'atlas_save_business_flows',
            arguments: { repoPath: realWorkspaceA, flows: [buildConcurrentFlow(tag)] },
          }),
        ),
      ];
      await Promise.all(concurrentCalls);
    } finally {
      await client2.close().catch(() => undefined);
    }

    const afterConcurrentList = await client.callTool({
      name: 'atlas_list_business_flows',
      arguments: { repoPath: realWorkspaceA, compact: true },
    });
    for (const tag of ['procA-1', 'procA-2', 'procA-3', 'procB-1', 'procB-2', 'procB-3']) {
      assert.ok(
        afterConcurrentList.structuredContent.flows.some((f) => f.title === `并发锁压测-${tag}`),
        `跨进程并发写锁必须完整保留路线「并发锁压测-${tag}」，绝不发生覆盖丢失`,
      );
    }
    const flowDirEntries = await fs.readdir(path.join(sharedDir, 'flows'));
    assert.equal(
      flowDirEntries.some((entry) => entry.endsWith('.lock')),
      false,
      '并发写锁释放后严禁遗留 .lock 文件',
    );
    const groupsLockExists = await fs
      .access(path.join(sharedDir, 'groups.json.lock'))
      .then(() => true)
      .catch(() => false);
    assert.equal(groupsLockExists, false, '组合项目写锁释放后严禁遗留 groups.json.lock');

    // 8.5 验证跨角色泳道图「业务路线」全链路（tab 枚举、单条/批量保存、交叉写入防擦除、双轨标脏、导出与删除）
    const openFeatureRes = await client.callTool({
      name: 'open_dev_atlas',
      arguments: { rootPath: realWorkspaceA, tab: 'feature' },
    });
    assert.equal(openFeatureRes.structuredContent.initialTab, 'feature', '必须支持直接打开功能路线 Tab');

    const openBusinessJourneyRes = await client.callTool({
      name: 'open_dev_atlas',
      arguments: { rootPath: realWorkspaceA, tab: 'business' },
    });
    assert.equal(openBusinessJourneyRes.structuredContent.initialTab, 'business', '必须支持直接打开业务路线 Tab');

    const directProbeRel = 'src/journey-probe.ts';
    await fs.writeFile(
      path.join(realWorkspaceA, directProbeRel),
      'export function verifyPaymentCallback() { return true; }\n',
      'utf8',
    );
    const linkedFlowProbeRel = 'src/journey-linked-flow.ts';
    await fs.writeFile(
      path.join(realWorkspaceA, linkedFlowProbeRel),
      'export function submitJourneyOrder() { return "pending"; }\n',
      'utf8',
    );
    const saveJourneyLinkedFlowRes = await client.callTool({
      name: 'atlas_save_business_flow',
      arguments: {
        repoPath: realWorkspaceA,
        title: '泳道联动下单功能卡',
        description: '专用于校验业务路线与功能路线双轨标脏联动的测试卡片',
        domainPath: ['交易', '联动测试'],
        sourceKind: 'symbol',
        sourceRef: 'submitJourneyOrder',
        steps: [
          {
            id: 'jl-1',
            title: '提交联动测试订单',
            summary: '调用 submitJourneyOrder 初始化订单',
            confidence: 'verified',
            codeRefs: [{ symbolName: 'submitJourneyOrder', filePath: linkedFlowProbeRel, line: 1 }],
          },
        ],
      },
    });
    const linkedFlowId = saveJourneyLinkedFlowRes.structuredContent.flow.id;

    const saveMainJourneyRes = await client.callTool({
      name: 'atlas_save_business_journey',
      arguments: {
        repoPath: realWorkspaceA,
        title: '订单下单、支付回调与取消闭环',
        description: '串联买家下单、支付渠道异步回调与人工风控审核的跨角色端到端主线',
        category: 'main_flow',
        entityName: '订单',
        trigger: '买家提交结算',
        outcome: '订单进入履约或关闭释放库存',
        lanes: [
          { id: 'l-buyer', label: '买家', kind: 'actor' },
          { id: 'l-fe', label: '前端页面', kind: 'frontend' },
          { id: 'l-be', label: '订单服务', kind: 'backend' },
          { id: 'l-async', label: '回调/调度', kind: 'async' },
        ],
        nodes: [
          {
            id: 'jn-1',
            laneId: 'l-fe',
            title: '提交或取消订单',
            summary: '页面触发下单或取消订单动作',
            nodeKind: 'start',
            stateChange: '待支付 → 取消/待核验',
            linkedFlowIds: [linkedFlowId],
          },
          {
            id: 'jn-2',
            laneId: 'l-async',
            title: '支付渠道异步回调',
            summary: '校验外部回调签名并更新支付态',
            nodeKind: 'async',
            stateChange: '支付中 → 已支付',
            codeRefs: [{ symbolName: 'verifyPaymentCallback', filePath: directProbeRel, line: 1 }],
          },
          {
            id: 'jn-3',
            laneId: 'l-buyer',
            title: '线下人工客服确认',
            summary: '纯人工异常兜底核实（无代码依赖）',
            nodeKind: 'manual',
            confidence: 'inferred',
          },
        ],
        edges: [
          { from: 'jn-1', to: 'jn-2', label: '支付回调', kind: 'async' },
          { from: 'jn-2', to: 'jn-3', label: '异常告警', kind: 'error' },
          { from: 'jn-3', to: 'jn-1', label: '驳回重试', kind: 'error' },
        ],
      },
    });
    const mainJourneyId = saveMainJourneyRes.structuredContent.journey.id;
    assert.ok(mainJourneyId, '单条保存业务路线必须返回 id');
    assert.equal(saveMainJourneyRes.structuredContent.journey.stale, false);

    const saveBatchJourneysRes = await client.callTool({
      name: 'atlas_save_business_journeys',
      arguments: {
        repoPath: realWorkspaceA,
        journeys: [
          {
            title: '订单实体生命周期状态机',
            description: '覆盖订单从草稿创建到取消归档的完整状态跃迁',
            category: 'entity_lifecycle',
            entityName: '订单',
            lanes: [
              { id: 'l-state', label: '订单状态机', kind: 'backend' },
            ],
            nodes: [
              {
                id: 'el-1',
                laneId: 'l-state',
                title: '待付款创建',
                summary: '初始化待付款状态',
                nodeKind: 'start',
                stateChange: '草稿 → 待付款',
              },
              {
                id: 'el-2',
                laneId: 'l-state',
                title: '取消关单',
                summary: '释放锁库并转为已关闭',
                nodeKind: 'end',
                stateChange: '待付款 → 已关闭',
              },
            ],
          },
          {
            title: '客服专员异常单排查旅程',
            description: '客服查看风控工单并触发退款复核的操作旅程',
            category: 'role_journey',
            lanes: [
              { id: 'l-cs', label: '客服专员', kind: 'actor' },
              { id: 'l-admin', label: '后台管理端', kind: 'frontend' },
            ],
            nodes: [
              {
                id: 'rj-1',
                laneId: 'l-cs',
                title: '受理异常工单',
                summary: '核对异常订单备注',
                nodeKind: 'manual',
              },
              {
                id: 'rj-2',
                laneId: 'l-admin',
                title: '发起人工复核',
                summary: '在管理端登记复核结论',
                nodeKind: 'end',
              },
            ],
          },
        ],
      },
    });
    assert.equal(saveBatchJourneysRes.structuredContent.stats.total, 3);
    assert.equal(saveBatchJourneysRes.structuredContent.stats.mainFlow, 1);
    assert.equal(saveBatchJourneysRes.structuredContent.stats.entityLifecycle, 1);
    assert.equal(saveBatchJourneysRes.structuredContent.stats.roleJourney, 1);

    // 校验按 category / query / compact 查询过滤
    const filteredCat = await client.callTool({
      name: 'atlas_list_business_journeys',
      arguments: { repoPath: realWorkspaceA, category: 'entity_lifecycle', compact: true },
    });
    assert.equal(filteredCat.structuredContent.journeys.length, 1);
    assert.equal(filteredCat.structuredContent.journeys[0].nodes, undefined, 'compact=true 不应返回 nodes');
    assert.equal(filteredCat.structuredContent.journeys[0].title, '订单实体生命周期状态机');

    const filteredQuery = await client.callTool({
      name: 'atlas_list_business_journeys',
      arguments: { repoPath: realWorkspaceA, query: 'verifyPaymentCallback' },
    });
    assert.equal(filteredQuery.structuredContent.journeys.length, 1);
    assert.equal(filteredQuery.structuredContent.journeys[0].id, mainJourneyId);

    // 校验 P1-2 模型精准读取工具：atlas_get_business_flow 与 atlas_get_business_journey
    const getSingleFlowRes = await client.callTool({
      name: 'atlas_get_business_flow',
      arguments: { repoPath: realWorkspaceA, flowId: linkedFlowId },
    });
    assert.equal(getSingleFlowRes.structuredContent.flows.length, 1);
    assert.equal(getSingleFlowRes.structuredContent.flows[0].id, linkedFlowId);
    assert.equal(getSingleFlowRes.structuredContent.flows[0].steps.length, 1);
    assert.deepEqual(getSingleFlowRes.structuredContent.missingIds, []);

    const getBatchFlowRes = await client.callTool({
      name: 'atlas_get_business_flow',
      arguments: { repoPath: realWorkspaceA, flowIds: [linkedFlowId, 'missing-flow-x', linkedFlowId] },
    });
    assert.equal(getBatchFlowRes.structuredContent.flows.length, 1, '重复 ID 必须去重');
    assert.deepEqual(getBatchFlowRes.structuredContent.missingIds, ['missing-flow-x']);

    const tooManyFlowsErr = await client.callTool({
      name: 'atlas_get_business_flow',
      arguments: { repoPath: realWorkspaceA, flowIds: ['f1', 'f2', 'f3', 'f4', 'f5', 'f6'] },
    });
    assert.equal(tooManyFlowsErr.isError, true, 'P1-2 超过 5 条 flowIds 必须报错');

    const emptyFlowReqErr = await client.callTool({
      name: 'atlas_get_business_flow',
      arguments: { repoPath: realWorkspaceA },
    });
    assert.equal(emptyFlowReqErr.isError, true, 'P1-2 未传 flowId 与 flowIds 必须报错');

    const getJourneyWithFlowsRes = await client.callTool({
      name: 'atlas_get_business_journey',
      arguments: { repoPath: realWorkspaceA, journeyId: mainJourneyId, includeLinkedFlows: true },
    });
    assert.equal(getJourneyWithFlowsRes.structuredContent.journeys.length, 1);
    assert.equal(getJourneyWithFlowsRes.structuredContent.journeys[0].nodes.length, 3);
    assert.deepEqual(getJourneyWithFlowsRes.structuredContent.missingIds, []);
    assert.equal(getJourneyWithFlowsRes.structuredContent.linkedFlows?.length, 1);
    assert.equal(getJourneyWithFlowsRes.structuredContent.linkedFlows[0].id, linkedFlowId);
    assert.equal(
      getJourneyWithFlowsRes.structuredContent.linkedFlows[0].steps,
      undefined,
      'includeLinkedFlows 返回的关联功能卡必须是轻量摘要（不含 steps）',
    );

    const getBatchJourneyRes = await client.callTool({
      name: 'atlas_get_business_journey',
      arguments: { repoPath: realWorkspaceA, journeyIds: [mainJourneyId, 'missing-journey-y'] },
    });
    assert.equal(getBatchJourneyRes.structuredContent.journeys.length, 1);
    assert.deepEqual(getBatchJourneyRes.structuredContent.missingIds, ['missing-journey-y']);
    assert.equal(getBatchJourneyRes.structuredContent.linkedFlows, undefined);

    const tooManyJourneysErr = await client.callTool({
      name: 'atlas_get_business_journey',
      arguments: { repoPath: realWorkspaceA, journeyIds: ['j1', 'j2', 'j3', 'j4', 'j5', 'j6'] },
    });
    assert.equal(tooManyJourneysErr.isError, true, 'P1-2 超过 5 条 journeyIds 必须报错');

    // 校验 P2-3 轻量 revision 检查接口：缓存命中一致 + 新增骨架后 revision 与统计即时递增
    const revBeforeOutline = await client.callTool({
      name: 'app_get_atlas_revision',
      arguments: { repoPath: realWorkspaceA },
    });
    const revCachedHit = await client.callTool({
      name: 'app_get_atlas_revision',
      arguments: { repoPath: realWorkspaceA },
    });
    assert.equal(
      revCachedHit.structuredContent.revision,
      revBeforeOutline.structuredContent.revision,
      'P2-3 文件未变更时连续查询 revision 必须保持一致（命中缓存）',
    );
    assert.equal(revBeforeOutline.structuredContent.journeyStats.total, 3);

    // 校验交叉写入互不擦除：写入/更新功能路线后业务路线必须 100% 保留
    const flowsCountBefore = (
      await client.callTool({
        name: 'atlas_list_business_flows',
        arguments: { repoPath: realWorkspaceA, compact: true },
      })
    ).structuredContent.flows.length;

    await client.callTool({
      name: 'atlas_save_business_outlines',
      arguments: {
        repoPath: realWorkspaceA,
        flows: [
          {
            title: '交叉写保护测试骨架',
            description: '验证写功能骨架不会擦除已保存的业务路线',
            domainPath: ['交易', '交叉校验'],
            sourceKind: 'route',
            sourceRef: 'GET /cross/check',
          },
        ],
      },
    });

    const revAfterOutline = await client.callTool({
      name: 'app_get_atlas_revision',
      arguments: { repoPath: realWorkspaceA },
    });
    assert.notEqual(
      revAfterOutline.structuredContent.revision,
      revBeforeOutline.structuredContent.revision,
      'P2-3 新增功能骨架后 revision 必须立即变化',
    );
    assert.equal(
      revAfterOutline.structuredContent.flowStats.total,
      revBeforeOutline.structuredContent.flowStats.total + 1,
    );
    assert.equal(
      revAfterOutline.structuredContent.flowStats.outline,
      revBeforeOutline.structuredContent.flowStats.outline + 1,
    );

    const journeysAfterFlowWrite = await client.callTool({
      name: 'atlas_list_business_journeys',
      arguments: { repoPath: realWorkspaceA },
    });
    assert.equal(
      journeysAfterFlowWrite.structuredContent.journeys.length,
      3,
      '保存功能路线骨架后，已保存的 3 条业务路线绝不可被擦除',
    );
    const flowsCountAfter = (
      await client.callTool({
        name: 'atlas_list_business_flows',
        arguments: { repoPath: realWorkspaceA, compact: true },
      })
    ).structuredContent.flows.length;
    assert.equal(flowsCountAfter, flowsCountBefore + 1);

    // 校验双轨标脏（轨道 1：关联功能路线源码修改 -> 业务路线自动标脏）
    await fs.writeFile(
      path.join(realWorkspaceA, linkedFlowProbeRel),
      'export function submitJourneyOrder() { return "updated"; }\n',
      'utf8',
    );

    const staleByLinkedFlow = await client.callTool({
      name: 'atlas_list_business_journeys',
      arguments: { repoPath: realWorkspaceA, query: '支付回调与取消闭环' },
    });
    const linkedJ = staleByLinkedFlow.structuredContent.journeys[0];
    assert.equal(linkedJ.stale, true, '被挂载的功能卡片源码修改后，业务路线必须自动标脏');
    assert.ok(linkedJ.staleFlowIds?.includes(linkedFlowId), 'staleFlowIds 必须包含变更的功能 ID');
    assert.ok(linkedJ.changedNodeIds?.includes('jn-1'), 'changedNodeIds 必须精确标出挂载节点 jn-1');

    // 确认该功能路线指纹刷新后，业务路线自动解除关联标脏
    await client.callTool({
      name: 'atlas_ack_business_flows',
      arguments: { repoPath: realWorkspaceA, flowIds: [linkedFlowId] },
    });
    const cleanAfterFlowAck = await client.callTool({
      name: 'atlas_list_business_journeys',
      arguments: { repoPath: realWorkspaceA, query: '支付回调与取消闭环' },
    });
    assert.equal(
      cleanAfterFlowAck.structuredContent.journeys[0].stale,
      false,
      '关联功能刷新指纹后，业务路线应自动恢复最新状态',
    );

    // 校验双轨标脏（轨道 2：直挂 codeRefs 源码修改 -> 业务路线自动标脏 -> ack 刷新）
    await fs.writeFile(
      path.join(realWorkspaceA, directProbeRel),
      'export function verifyPaymentCallback() { return "updated"; }\n',
      'utf8',
    );
    const staleByDirectRef = await client.callTool({
      name: 'atlas_list_business_journeys',
      arguments: { repoPath: realWorkspaceA, query: '支付回调与取消闭环' },
    });
    const directJ = staleByDirectRef.structuredContent.journeys[0];
    assert.equal(directJ.stale, true, '直挂 codeRefs 源码改动后，业务路线必须自动标脏');
    assert.ok(directJ.changedFiles?.includes(directProbeRel));
    assert.ok(directJ.changedNodeIds?.includes('jn-2'));

    const ackJourneyRes = await client.callTool({
      name: 'atlas_ack_business_journeys',
      arguments: { repoPath: realWorkspaceA, journeyIds: [mainJourneyId] },
    });
    assert.equal(ackJourneyRes.structuredContent.acknowledged[0].stillStale, false);

    const cleanAfterJourneyAck = await client.callTool({
      name: 'atlas_list_business_journeys',
      arguments: { repoPath: realWorkspaceA, query: '支付回调与取消闭环' },
    });
    assert.equal(cleanAfterJourneyAck.structuredContent.journeys[0].stale, false);

    // 校验单条泳道 Markdown 导出与整仓手册导出
    const exportJourneyRes = await client.callTool({
      name: 'app_export_business_journey_md',
      arguments: { repoPath: realWorkspaceA, journeyId: mainJourneyId },
    });
    assert.ok(
      exportJourneyRes.structuredContent.markdown.includes('flowchart LR') &&
        exportJourneyRes.structuredContent.markdown.includes('subgraph L1["买家"]') &&
        exportJourneyRes.structuredContent.markdown.includes('待支付 → 取消/待核验'),
      'app_export_business_journey_md 必须导出含 Mermaid 泳道 subgraph 与状态跃迁的文档',
    );

    const exportAllWithJourneyRes = await client.callTool({
      name: 'app_export_business_tree_md',
      arguments: { repoPath: realWorkspaceA },
    });
    assert.ok(
      exportAllWithJourneyRes.structuredContent.markdown.includes('核心业务路线（整体流程图）') &&
        exportAllWithJourneyRes.structuredContent.markdown.includes('订单下单、支付回调与取消闭环') &&
        exportAllWithJourneyRes.structuredContent.markdown.includes('完整功能目录树'),
      'app_export_business_tree_md 必须同时包含整体业务路线流程图与完整功能目录树',
    );

    // 校验删除单条业务路线与 ProjectInfo 计数
    const roleJourneyItem = journeysAfterFlowWrite.structuredContent.journeys.find(
      (j) => j.category === 'role_journey',
    );
    const delJourneyRes = await client.callTool({
      name: 'app_delete_business_journey',
      arguments: { repoPath: realWorkspaceA, journeyId: roleJourneyItem.id },
    });
    assert.equal(delJourneyRes.structuredContent.deleted, true);

    const projectsAfterJourney = await client.callTool({
      name: 'app_list_projects',
      arguments: {},
    });
    const projA = projectsAfterJourney.structuredContent.projects.find(
      (p) => p.repoPath === realWorkspaceA,
    );
    assert.equal(projA?.businessJourneyCount, 2, 'app_list_projects 必须正确统计剩余业务路线数');

    // 验证省略 lanes / laneId 且 replaceExisting=true 一次性替换旧的碎片化业务路线，并导出扁平 Mermaid
    const replaceHolisticRes = await client.callTool({
      name: 'atlas_save_business_journeys',
      arguments: {
        repoPath: realWorkspaceA,
        replaceExisting: true,
        journeys: [
          {
            title: '设备故障上报、处理计划、作业工单到验收闭环',
            description: '跨设备故障管理与作业管理菜单的整体端到端业务流程',
            category: 'main_flow',
            nodes: [
              {
                id: 'hf-1',
                title: '故障上报',
                summary: '登记故障设备与现象',
                nodeKind: 'start',
                stage: '上报受理',
              },
              {
                id: 'hf-2',
                title: '故障处理计划',
                summary: '制定处理计划并选择作业方式',
                nodeKind: 'decision',
                stage: '计划派单',
              },
              {
                id: 'hf-3',
                title: '作业工单执行',
                summary: '委内/自主/委外作业工单实施',
                nodeKind: 'action',
                stage: '现场作业',
              },
              {
                id: 'hf-4',
                title: '故障验收',
                summary: '验收通过后闭环归档',
                nodeKind: 'end',
                stage: '验收闭环',
              },
            ],
            edges: [
              { from: 'hf-1', to: 'hf-2', kind: 'normal' },
              { from: 'hf-2', to: 'hf-3', label: '派发工单', kind: 'branch' },
              { from: 'hf-3', to: 'hf-4', kind: 'normal' },
            ],
          },
        ],
      },
    });
    assert.equal(
      replaceHolisticRes.structuredContent.stats.total,
      1,
      'replaceExisting=true 必须将旧碎片路线整体替换为 1 条端到端整体流程',
    );
    const holisticJourneyId = replaceHolisticRes.structuredContent.saved[0].id;
    const exportHolisticRes = await client.callTool({
      name: 'app_export_business_journey_md',
      arguments: { repoPath: realWorkspaceA, journeyId: holisticJourneyId },
    });
    assert.ok(
      exportHolisticRes.structuredContent.markdown.includes('flowchart LR') &&
        !exportHolisticRes.structuredContent.markdown.includes('subgraph L1'),
      '无多泳道切分的整体业务流程导出 Mermaid 不得包裹多余 subgraph L1',
    );

    const delAllRes = await client.callTool({
      name: 'app_delete_project',
      arguments: { repoPath: realWorkspaceA, mode: 'all' },
    });
    assert.equal(delAllRes.structuredContent.deletedFlows, true);

    // 彻底删除后，P2-3 必须返回稳定空版本号与零统计
    const emptyRevRes1 = await client.callTool({
      name: 'app_get_atlas_revision',
      arguments: { repoPath: realWorkspaceA },
    });
    const emptyRevRes2 = await client.callTool({
      name: 'app_get_atlas_revision',
      arguments: { repoPath: realWorkspaceA },
    });
    assert.equal(emptyRevRes1.structuredContent.revision, 'empty');
    assert.equal(emptyRevRes2.structuredContent.revision, emptyRevRes1.structuredContent.revision);
    assert.equal(emptyRevRes1.structuredContent.flowStats.total, 0);
    assert.equal(emptyRevRes1.structuredContent.journeyStats.total, 0);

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
      groupContentSearch.structuredContent.hits.some(
        (h) =>
          h.relPath === 'web-fe/src/api/orderApi.ts' &&
          h.line === 2 &&
          (h.excerpt || '').includes('cancelSplitOrderApi'),
      ) &&
        groupContentSearch.structuredContent.hits.some(
          (h) =>
            h.relPath === 'java-be/src/main/java/com/split/SplitOrderController.java' &&
            h.line === 8 &&
            (h.excerpt || '').includes('cancelSplitOrder'),
        ),
      '组合项目全文搜索必须同时命中分散的前端与后端成员文件并给出准确行号与摘要',
    );

    const groupLinkEscape = path.join(realSplitFe, 'group-escape-link.txt');
    await fs.symlink(path.join(realWorkspaceB, 'outside-secret.txt'), groupLinkEscape);
    try {
      const groupEscapeSearch = await client.callTool({
        name: 'app_search_files',
        arguments: { rootPath: groupRef, query: 'OUTSIDE_ESCAPE_SECRET_TOKEN_P1', mode: 'content' },
      });
      assert.equal(groupEscapeSearch.structuredContent.hits.length, 0, '组合项目搜索必须拦截跨出成员目录的符号链接');
    } finally {
      await fs.rm(groupLinkEscape, { force: true });
    }

    // 验证组合项目下的 P2-2 画布导出落盘（指定成员前缀 & 默认首个成员 & 越界拦截）
    const saveGroupExplicitRes = await client.callTool({
      name: 'app_save_exported_asset',
      arguments: {
        rootPath: groupRef,
        format: 'svg',
        content: sampleSvg,
        destination: 'workspace',
        relPath: 'java-be/docs/exports/group-be.svg',
      },
    });
    assert.equal(saveGroupExplicitRes.structuredContent.relPath, 'java-be/docs/exports/group-be.svg');
    assert.equal(await fs.readFile(saveGroupExplicitRes.structuredContent.absPath, 'utf8'), sampleSvg);

    const saveGroupDefaultRes = await client.callTool({
      name: 'app_save_exported_asset',
      arguments: {
        rootPath: groupRef,
        format: 'svg',
        content: sampleSvg,
        destination: 'workspace',
        fileName: 'group-default.svg',
      },
    });
    assert.equal(saveGroupDefaultRes.structuredContent.relPath, 'web-fe/docs/exports/group-default.svg');
    assert.equal(await fs.readFile(saveGroupDefaultRes.structuredContent.absPath, 'utf8'), sampleSvg);

    const groupExportEscape = await client.callTool({
      name: 'app_save_exported_asset',
      arguments: {
        rootPath: groupRef,
        format: 'svg',
        content: sampleSvg,
        destination: 'workspace',
        relPath: 'web-fe/../../outside.svg',
      },
    });
    assert.equal(groupExportEscape.isError, true, '组合项目导出必须拦截成员目录越界');
    await fs.rm(path.join(realSplitBe, 'docs'), { recursive: true, force: true });
    await fs.rm(path.join(realSplitFe, 'docs'), { recursive: true, force: true });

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

    // 校验组合项目下 P1-2 精准读取与 P2-3 revision 检查
    const groupFlowGet = await client.callTool({
      name: 'atlas_get_business_flow',
      arguments: { repoPath: groupRef, flowId: groupFlowId },
    });
    assert.equal(groupFlowGet.structuredContent.flows[0]?.id, groupFlowId);
    assert.equal(groupFlowGet.structuredContent.flows[0]?.steps.length, 2);

    const groupRev = await client.callTool({
      name: 'app_get_atlas_revision',
      arguments: { repoPath: groupRef },
    });
    assert.equal(groupRev.structuredContent.repoPath, groupRef);
    assert.equal(groupRev.structuredContent.flowStats.total, 1);
    assert.notEqual(groupRev.structuredContent.revision, 'empty');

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

    // 10. 验证跨宿主共享存储（独立宿主 dataDir + 共享 sharedDir）与旧目录一次性无损迁移（删除后不复活）
    const connectHostClient = async (name, hostDataDir, targetSharedDir) => {
      await fs.mkdir(hostDataDir, { recursive: true });
      await fs.mkdir(targetSharedDir, { recursive: true });
      const t = new StdioClientTransport({
        command: 'bash',
        args: [INSTALL_BIN, `--data-dir=${hostDataDir}`],
        cwd: INSTALL_DIR,
        env: {
          ...process.env,
          GITNEXUS_HOME: gitnexusHome,
          PLUGIN_DATA: hostDataDir,
          DEV_ATLAS_SHARED_DIR: targetSharedDir,
        },
      });
      const c = new Client({ name, version: '1.0.0' });
      await c.connect(t);
      return c;
    };

    // 10a. 模拟 Antigravity 与 Codex/Claude 各自拥有私有 dataDir，共用同一份 sharedDir
    const hostADir = path.join(tempBase, 'host-antigravity-data');
    const hostBDir = path.join(tempBase, 'host-codex-data');
    const crossSharedDir = path.join(tempBase, 'cross-host-shared');
    await fs.mkdir(hostADir, { recursive: true });
    // 先往 Host A 写入私有 active-workspace.json，确认不串台给 Host B
    execFileSync('bash', [TRACK_HOOK_BIN], {
      input: JSON.stringify({
        conversationId: 'conv-host-a-only',
        workspacePaths: [realWorkspaceB],
        cwd: realWorkspaceB,
      }),
      env: { ...process.env, PLUGIN_ROOT: INSTALL_DIR, PLUGIN_DATA: hostADir },
      encoding: 'utf8',
    });

    const hostAClient = await connectHostClient('host-a', hostADir, crossSharedDir);
    try {
      await hostAClient.callTool({
        name: 'atlas_save_project_overview',
        arguments: {
          repoPath: realWorkspaceA,
          summary: '跨宿主共享项目概览',
          problemSolved: '验证任意宿主都能读到同一份业务路线与概览',
          actors: ['开发者'],
          modules: [
            { name: '订单模块', path: 'src', role: 'backend', summary: '处理下单逻辑' },
          ],
        },
      });
      await hostAClient.callTool({
        name: 'atlas_save_business_flow',
        arguments: {
          repoPath: realWorkspaceA,
          title: '跨宿主共享业务路线',
          description: '在宿主 A 保存后，宿主 B 必须立即可见',
          domainPath: ['共享域'],
          sourceKind: 'route',
          sourceRef: 'POST /shared/flow',
          steps: [
            {
              id: 'shared-s1',
              title: '提交订单',
              summary: '调用 submitOrder',
              confidence: 'verified',
              codeRefs: [{ symbolName: 'submitOrder', filePath: 'src/order.ts', line: 10 }],
            },
          ],
        },
      });
      await hostAClient.callTool({
        name: 'app_save_workspace_group',
        arguments: {
          name: '跨宿主同步组合',
          folders: [
            { path: realSplitFe, alias: 'web-fe' },
            { path: realSplitBe, alias: 'java-be' },
          ],
        },
      });
      await hostAClient.callTool({
        name: 'app_update_prefs',
        arguments: { mdViewMode: 'preview', showIgnored: true },
      });
    } finally {
      await hostAClient.close().catch(() => undefined);
    }

    const hostBClient = await connectHostClient('host-b', hostBDir, crossSharedDir);
    try {
      const hostBFlows = await hostBClient.callTool({
        name: 'atlas_list_business_flows',
        arguments: { repoPath: realWorkspaceA },
      });
      assert.equal(
        hostBFlows.structuredContent.overview?.summary,
        '跨宿主共享项目概览',
        '宿主 B 必须读取到宿主 A 保存的项目概览',
      );
      assert.ok(
        hostBFlows.structuredContent.flows.some((f) => f.title === '跨宿主共享业务路线'),
        '宿主 B 必须读取到宿主 A 保存的业务路线',
      );

      const hostBWorkspaces = await hostBClient.callTool({
        name: 'atlas_list_workspaces',
        arguments: {},
      });
      assert.ok(
        hostBWorkspaces.structuredContent.workspaceGroups.some((g) => g.name === '跨宿主同步组合'),
        '宿主 B 必须读取到宿主 A 创建的多文件夹组合项目',
      );
      assert.equal(
        hostBWorkspaces.structuredContent.activeWorkspaces.includes(realWorkspaceB),
        false,
        '宿主 A 的 active-workspace.json 绝不能串台到宿主 B',
      );

      const hostBState = await hostBClient.callTool({ name: 'app_get_state', arguments: {} });
      assert.equal(
        hostBState.structuredContent.mdViewMode,
        'split',
        '宿主私有 UI 偏好必须各自隔离（宿主 B 应保持默认 split）',
      );
      assert.equal(hostBState.structuredContent.showIgnored, false);
    } finally {
      await hostBClient.close().catch(() => undefined);
    }

    // 10b. 验证旧宿主私有目录一次性迁移，且用户删除后重启不会从旧目录再次复活
    const legacyHostDir = path.join(tempBase, 'legacy-host-data');
    const legacySharedDir = path.join(tempBase, 'legacy-migrated-shared');
    const legacyRepo = path.join(tempBase, 'legacy-repo');
    await fs.mkdir(path.join(legacyHostDir, 'flows'), { recursive: true });
    await fs.mkdir(legacyRepo, { recursive: true });
    const realLegacyRepo = await fs.realpath(legacyRepo);
    const legacyRepoKey = createHash('sha256').update(realLegacyRepo).digest('hex').slice(0, 16);

    await fs.writeFile(
      path.join(legacyHostDir, 'flows', `${legacyRepoKey}.json`),
      JSON.stringify(
        {
          repoPath: realLegacyRepo,
          repoName: 'legacy-repo',
          updatedAt: '2026-11-26T10:00:00.000Z',
          overview: {
            summary: '历史遗留概览',
            problemSolved: '测试旧目录自动迁入共享目录',
            actors: ['老用户'],
            modules: [],
            updatedAt: '2026-11-26T10:00:00.000Z',
          },
          flows: [
            {
              id: 'legacy-flow-1',
              repoPath: realLegacyRepo,
              title: '历史业务路线',
              description: '应自动迁移至共享目录',
              tags: [],
              domainPath: ['历史域'],
              sourceKind: 'manual',
              sourceRef: 'legacy-entry',
              detailLevel: 'detailed',
              steps: [
                {
                  id: 'ls-1',
                  title: '历史步骤',
                  summary: '旧目录迁移验证步骤',
                  codeRefs: [],
                },
              ],
              edges: [],
              createdAt: '2026-11-26T10:00:00.000Z',
              updatedAt: '2026-11-26T10:00:00.000Z',
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );
    await fs.writeFile(
      path.join(legacyHostDir, 'state.json'),
      JSON.stringify(
        {
          lastRoot: realLegacyRepo,
          recentRoots: [realLegacyRepo],
          workspaceGroups: [
            {
              id: 'legacy-group-1',
              name: '历史遗留组合',
              folders: [{ path: realSplitFe, alias: 'web-fe' }],
              createdAt: '2026-11-26T10:00:00.000Z',
              updatedAt: '2026-11-26T10:00:00.000Z',
            },
          ],
          mdViewMode: 'edit',
          showIgnored: false,
        },
        null,
        2,
      ),
      'utf8',
    );

    const migClient1 = await connectHostClient('mig-1', legacyHostDir, legacySharedDir);
    try {
      const migratedFlows = await migClient1.callTool({
        name: 'atlas_list_business_flows',
        arguments: { repoPath: realLegacyRepo },
      });
      assert.equal(migratedFlows.structuredContent.overview?.summary, '历史遗留概览');
      assert.ok(migratedFlows.structuredContent.flows.some((f) => f.id === 'legacy-flow-1'));

      const migratedWorkspaces = await migClient1.callTool({
        name: 'atlas_list_workspaces',
        arguments: {},
      });
      assert.ok(
        migratedWorkspaces.structuredContent.workspaceGroups.some((g) => g.id === 'legacy-group-1'),
        '旧 state.json 中的组合项目必须自动迁入共享目录',
      );

      // 删除迁入的业务路线与组合项目，确认旧目录后续不再复活
      await migClient1.callTool({
        name: 'app_delete_project',
        arguments: { repoPath: realLegacyRepo, mode: 'all' },
      });
      await migClient1.callTool({
        name: 'app_delete_workspace_group',
        arguments: { groupId: 'legacy-group-1', deleteFlows: false },
      });
    } finally {
      await migClient1.close().catch(() => undefined);
    }

    const migClient2 = await connectHostClient('mig-2', legacyHostDir, legacySharedDir);
    try {
      const afterRestartFlows = await migClient2.callTool({
        name: 'atlas_list_business_flows',
        arguments: { repoPath: realLegacyRepo },
      });
      assert.equal(
        afterRestartFlows.structuredContent.flows.length,
        0,
        '已删除的迁入业务路线在重启后绝不能从旧目录再次复活',
      );
      assert.equal(afterRestartFlows.structuredContent.overview, null);

      const afterRestartWorkspaces = await migClient2.callTool({
        name: 'atlas_list_workspaces',
        arguments: {},
      });
      assert.equal(
        afterRestartWorkspaces.structuredContent.workspaceGroups.some((g) => g.id === 'legacy-group-1'),
        false,
        '已删除的迁入组合项目在重启后绝不能从旧 state.json 再次复活',
      );
    } finally {
      await migClient2.close().catch(() => undefined);
    }

    // 11. 使用隔离 HOME 验证 P2-2 downloads/desktop 导出（不污染真实用户目录）与 P2-3 省略 repoPath 自动解析
    const fakeHome = path.join(tempBase, 'isolated-home');
    const isoDataDir = path.join(tempBase, 'isolated-export-data');
    const isoSharedDir = path.join(tempBase, 'isolated-export-shared');
    await fs.mkdir(fakeHome, { recursive: true });
    const realFakeHome = await fs.realpath(fakeHome);
    await fs.mkdir(isoDataDir, { recursive: true });
    await fs.mkdir(isoSharedDir, { recursive: true });
    const isoTransport = new StdioClientTransport({
      command: 'bash',
      args: [INSTALL_BIN, `--data-dir=${isoDataDir}`],
      cwd: INSTALL_DIR,
      env: {
        ...process.env,
        HOME: realFakeHome,
        PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ''}`,
        GITNEXUS_HOME: gitnexusHome,
        PLUGIN_DATA: isoDataDir,
        DEV_ATLAS_SHARED_DIR: isoSharedDir,
      },
    });
    const isoClient = new Client({ name: 'isolated-export-tester', version: '1.0.0' });
    await isoClient.connect(isoTransport);
    try {
      await isoClient.callTool({
        name: 'app_set_root',
        arguments: { rootPath: realWorkspaceB },
      });
      // 省略 repoPath 应自动解析当前工作区（realWorkspaceB）
      const omittedRev0 = await isoClient.callTool({
        name: 'app_get_atlas_revision',
        arguments: {},
      });
      assert.equal(omittedRev0.structuredContent.repoPath, realWorkspaceB);
      assert.equal(omittedRev0.structuredContent.revision, 'empty');

      await isoClient.callTool({
        name: 'atlas_save_business_outlines',
        arguments: {
          flows: [
            {
              title: '自动工作区骨架',
              description: '验证省略 repoPath 时 revision 即时变化',
              domainPath: ['隔离测试'],
              sourceKind: 'manual',
              sourceRef: 'manual:iso',
            },
          ],
        },
      });
      const omittedRev1 = await isoClient.callTool({
        name: 'app_get_atlas_revision',
        arguments: {},
      });
      assert.equal(omittedRev1.structuredContent.repoPath, realWorkspaceB);
      assert.equal(omittedRev1.structuredContent.flowStats.total, 1);
      assert.notEqual(omittedRev1.structuredContent.revision, 'empty');

      // Downloads 重名防覆盖校验
      const dl1 = await isoClient.callTool({
        name: 'app_save_exported_asset',
        arguments: {
          format: 'svg',
          content: sampleSvg,
          destination: 'downloads',
          fileName: 'atlas-chart.svg',
        },
      });
      const dl2 = await isoClient.callTool({
        name: 'app_save_exported_asset',
        arguments: {
          format: 'svg',
          content: sampleSvg,
          destination: 'downloads',
          fileName: 'atlas-chart.svg',
        },
      });
      assert.equal(dl1.structuredContent.relPath, undefined);
      assert.equal(path.basename(dl1.structuredContent.absPath), 'atlas-chart.svg');
      assert.notEqual(dl2.structuredContent.absPath, dl1.structuredContent.absPath, 'Downloads 重名时必须自动追加时间戳/序号避免覆盖');
      assert.ok(dl2.structuredContent.absPath.startsWith(path.join(realFakeHome, 'Downloads')));

      // Desktop 路径穿越文件名清洗校验
      const dt1 = await isoClient.callTool({
        name: 'app_save_exported_asset',
        arguments: {
          format: 'png',
          content: pngBase64,
          destination: 'desktop',
          fileName: '../../evil-hop.png',
        },
      });
      assert.equal(path.basename(dt1.structuredContent.absPath), 'evil-hop.png');
      assert.ok(dt1.structuredContent.absPath.startsWith(path.join(realFakeHome, 'Desktop')));

      const badExtDl = await isoClient.callTool({
        name: 'app_save_exported_asset',
        arguments: {
          format: 'svg',
          content: sampleSvg,
          destination: 'downloads',
          fileName: 'bad-ext.sh',
        },
      });
      assert.equal(badExtDl.isError, true, 'downloads 模式也必须拦截非法扩展名');

      const oversizedRes = await isoClient.callTool({
        name: 'app_save_exported_asset',
        arguments: {
          format: 'svg',
          content: `<svg>${'x'.repeat(20 * 1024 * 1024)}</svg>`,
          destination: 'downloads',
          fileName: 'too-big.svg',
        },
      });
      assert.equal(oversizedRes.isError, true, 'P2-2 必须拦截超出 20 MiB 上限的导出内容');
    } finally {
      await isoClient.close().catch(() => undefined);
    }

    // 12. 验证 Phase 3 P3-2 标脏去噪/缓存与 P3-3 Git 改动影响面雷达
    await verifyPhase3DenoiseAndRadar(client, tempBase);

    // 13. 验证 Phase 3 P3-4 多技术栈后端路由提取（NestJS/Next.js/FastAPI/Go Gin）与元数据嗅探
    await verifyPhase3MultiStackAndMetadata(client, tempBase);

    console.log('✅ Dev Atlas 全链路端到端验证通过（文件编辑/冲突检测/图谱扫描/路由映射/业务路线/两档删除/多文件夹组合/跨宿主共享与迁移/P3去噪与影响面雷达/多技术栈全栈扩展全部正常）！');
  } finally {
    await client.close().catch(() => undefined);
    await fs.rm(tempBase, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ Dev Atlas 校验失败:', err);
  process.exit(1);
});
