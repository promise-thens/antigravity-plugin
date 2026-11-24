import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';

const INSTALL_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'lite-editor');
const INSTALL_BIN = path.join(INSTALL_DIR, 'bin', 'start-server.sh');
const TRACK_HOOK_BIN = path.join(INSTALL_DIR, 'bin', 'track-workspace.sh');

/** 端到端验证已安装到 ~/.gemini/config/plugins/lite-editor/ 的 MCP 服务、钩子追踪与单文件 UI 资源 */
async function main() {
  const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lite-editor-verify-'));
  const dataDir = path.join(tempBase, 'data');
  const workspaceDir = path.join(tempBase, 'workspace');
  const workspaceDirB = path.join(tempBase, 'workspace-b');
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(workspaceDirB, { recursive: true });
  await fs.mkdir(path.join(workspaceDir, '.git'), { recursive: true });
  await fs.mkdir(path.join(workspaceDir, 'node_modules', 'pkg'), { recursive: true });
  await fs.writeFile(path.join(workspaceDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  await fs.writeFile(path.join(workspaceDir, 'node_modules', 'pkg', 'index.js'), 'export {};\n', 'utf8');
  await fs.writeFile(path.join(workspaceDir, 'README.md'), '# Hello\n\n- [ ] Task 1\n', 'utf8');
  await fs.writeFile(path.join(workspaceDir, '.gitignore'), 'dist/\n', 'utf8');

  // 预写入包含插件自身安装目录的脏历史，验证 StateStore 自动剔除插件目录
  await fs.writeFile(
    path.join(dataDir, 'state.json'),
    JSON.stringify({
      lastRoot: INSTALL_DIR,
      recentRoots: [INSTALL_DIR],
      mdViewMode: 'split',
      showIgnored: false,
    }),
    'utf8',
  );

  // 测试活跃工作区追踪钩子脚本：按先后顺序触发 conv-a 与 conv-b
  const hookOutA = execFileSync('bash', [TRACK_HOOK_BIN], {
    input: JSON.stringify({
      conversationId: 'conv-a',
      workspacePaths: [workspaceDir],
      cwd: workspaceDir,
    }),
    env: { ...process.env, PLUGIN_ROOT: INSTALL_DIR, PLUGIN_DATA: dataDir },
    encoding: 'utf8',
  });
  assert.equal(hookOutA.trim(), '{}', 'track-workspace.sh 必须静默输出 {}');

  const hookOutB = execFileSync('bash', [TRACK_HOOK_BIN], {
    input: JSON.stringify({
      conversationId: 'conv-b',
      workspacePaths: [workspaceDirB],
      cwd: workspaceDirB,
    }),
    env: { ...process.env, PLUGIN_ROOT: INSTALL_DIR, PLUGIN_DATA: dataDir },
    encoding: 'utf8',
  });
  assert.equal(hookOutB.trim(), '{}');

  const activeSnap = JSON.parse(await fs.readFile(path.join(dataDir, 'active-workspace.json'), 'utf8'));
  const realWorkspace = await fs.realpath(workspaceDir);
  const realWorkspaceB = await fs.realpath(workspaceDirB);
  assert.equal(activeSnap.workspacePath, realWorkspaceB, 'hook 必须记录最新活跃工作区');
  assert.equal(activeSnap.byConversation['conv-a'], realWorkspace, 'hook 必须按 conversationId 记录各自目录');
  assert.equal(activeSnap.byConversation['conv-b'], realWorkspaceB);

  const transport = new StdioClientTransport({
    command: 'bash',
    args: [INSTALL_BIN, `--data-dir=${dataDir}`],
    cwd: INSTALL_DIR,
  });

  const client = new Client({ name: 'lite-editor-verifier', version: '0.1.0' });

  try {
    await client.connect(transport);

    // 1. 校验 capabilities、资源与单文件 HTML CSP 合规性
    const caps = client.getServerCapabilities();
    assert.ok(caps?.tools, 'Server 必须声明 tools 能力');
    assert.ok(caps?.resources, 'Server 必须声明 resources 能力');

    const { resources } = await client.listResources();
    const uiRes = resources.find((r) => r.uri === 'ui://lite-editor/app.html');
    assert.ok(uiRes, 'resources/list 必须包含 ui://lite-editor/app.html');
    assert.equal(uiRes.mimeType, 'text/html;profile=mcp-app');

    const readRes = await client.readResource({ uri: 'ui://lite-editor/app.html' });
    const htmlItem = readRes.contents[0];
    assert.ok(htmlItem && 'text' in htmlItem, 'resources/read 必须返回 HTML 文本');
    const html = htmlItem.text;
    assert.ok(html.length > 5000 && Buffer.byteLength(html, 'utf8') < 10 * 1024 * 1024, 'HTML 体积需非空且小于 10 MiB');
    assert.ok(!/<script[^>]+src=/i.test(html), '严禁外链 <script src=...>');
    assert.ok(!/<link[^>]+rel=["']stylesheet["']/i.test(html), '严禁外链 <link rel="stylesheet">');
    assert.ok(/<style[\s>]/i.test(html) && html.includes('--hl-keyword'), 'CSS 与高亮配色变量必须已内联进单文件 HTML');
    assert.ok(html.includes('[hidden]{display:none!important}') || html.includes('[hidden]'), '必须包含 [hidden] 显隐修复样式');
    assert.ok(html.includes('Vue') && html.includes('SCSS'), '必须打包进多语言语法高亮');
    assert.ok(html.includes('name="color-scheme"'), '必须声明 color-scheme 元标签');

    // 2. 校验工具列表与可见性隔离
    const { tools } = await client.listTools();
    const openTool = tools.find((t) => t.name === 'open_lite_editor');
    assert.ok(openTool, '必须存在 open_lite_editor 工具');
    const meta = openTool._meta;
    assert.equal(meta.ui.resourceUri, 'ui://lite-editor/app.html');
    const entrypoints = meta['com.google.antigravity/ui'].entrypoints;
    assert.deepEqual(entrypoints.map((e) => e.type).sort(), ['aux_pane', 'global']);

    const appTools = tools.filter((t) => t.name.startsWith('app_'));
    assert.ok(appTools.length >= 10, 'app_* 内部工具数量完整');
    for (const tool of appTools) {
      const vis = tool._meta?.ui?.visibility;
      assert.deepEqual(vis, ['app'], `${tool.name} 必须设置 visibility: ["app"]`);
    }

    // 3. 测试按 conversationId 精准打开各自项目（即使 conv-b 较新，conv-a 仍打开 realWorkspace）
    const convAOpen = await client.request(
      {
        method: 'tools/call',
        params: {
          name: 'open_lite_editor',
          arguments: {},
          _meta: { 'antigravity.google/conversation_id': 'conv-a' },
        },
      },
      CallToolResultSchema,
    );
    assert.equal(
      convAOpen.structuredContent?.rootPath,
      realWorkspace,
      '带有 conv-a 元数据时必须打开 conv-a 对应的项目目录',
    );

    const emptyOpen = await client.callTool({ name: 'open_lite_editor', arguments: {} });
    assert.ok(!emptyOpen.isError, '空参打开 open_lite_editor 不应报错');
    assert.equal(
      emptyOpen.structuredContent?.rootPath,
      realWorkspaceB,
      '无 conversationId 时必须回退到最新活跃项目目录，而不是插件目录',
    );
    assert.ok(
      Array.isArray(emptyOpen.structuredContent?.activeWorkspaces) &&
        emptyOpen.structuredContent.activeWorkspaces.includes(realWorkspace) &&
        emptyOpen.structuredContent.activeWorkspaces.includes(realWorkspaceB),
      '必须返回所有已发现的 activeWorkspaces 列表',
    );
    assert.ok(
      !emptyOpen.structuredContent?.recentRoots?.includes(INSTALL_DIR),
      '插件安装目录不得出现在 recentRoots 中',
    );

    // 4. 切换到测试工作区并验证持久化、偏好更新、噪音目录过滤与搜索
    const setRootRes = await client.callTool({
      name: 'app_set_root',
      arguments: { rootPath: workspaceDir },
    });
    assert.equal(setRootRes.structuredContent.rootPath, realWorkspace);
    const stateSaved = JSON.parse(await fs.readFile(path.join(dataDir, 'state.json'), 'utf8'));
    assert.equal(stateSaved.lastRoot, realWorkspace, '根目录应持久化到 ${PLUGIN_DATA}/state.json');

    const prefsRes = await client.callTool({
      name: 'app_update_prefs',
      arguments: { mdViewMode: 'preview', showIgnored: true },
    });
    assert.equal(prefsRes.structuredContent.mdViewMode, 'preview');
    assert.equal(prefsRes.structuredContent.showIgnored, true);

    const dirRes = await client.callTool({
      name: 'app_list_dir',
      arguments: { rootPath: realWorkspace, relPath: '', showIgnored: false },
    });
    const names = dirRes.structuredContent.entries.map((e) => e.name);
    assert.ok(!names.includes('.git') && !names.includes('node_modules'), '默认必须过滤 .git 与 node_modules');
    assert.ok(names.includes('README.md') && names.includes('.gitignore'), '应展示正常文件与配置文件');

    const searchRes = await client.callTool({
      name: 'app_search_files',
      arguments: { rootPath: realWorkspace, query: 'read', showIgnored: false },
    });
    const hits = searchRes.structuredContent.hits;
    assert.equal(hits[0]?.relPath, 'README.md');

    // 全文搜索应给出一基行号，过滤二进制、超大文件、忽略目录与链接。
    const needle = '测试搜索命中';
    const searchDir = path.join(realWorkspace, '搜索用例');
    await fs.mkdir(searchDir);
    await fs.writeFile(path.join(searchDir, 'demo.txt'), '第一行\r\n' + needle + '\r\n再次' + needle);
    await fs.writeFile(path.join(searchDir, 'binary'), '\0' + needle);
    await fs.writeFile(path.join(searchDir, 'large'), needle + ' '.repeat(2 * 1024 * 1024));
    await fs.writeFile(path.join(realWorkspace, 'node_modules', 'hidden.txt'), needle);
    await fs.symlink(realWorkspaceB, path.join(searchDir, 'outside'));
    await fs.writeFile(path.join(realWorkspaceB, 'outside.txt'), needle);
    const contentHits = await client.callTool({
      name: 'app_search_files', arguments: { rootPath: realWorkspace, query: needle, mode: 'content' },
    });
    assert.deepEqual(contentHits.structuredContent.hits.map(hit => [hit.relPath, hit.line, hit.excerpt]), [
      ['搜索用例/demo.txt', 2, needle], ['搜索用例/demo.txt', 3, '再次' + needle],
    ]);
    assert.equal(contentHits.structuredContent.truncated, false);

    // 5. 测试 CRUD、读取、stat 监测、保存以及外部修改冲突检测
    await client.callTool({
      name: 'app_fs_mutate',
      arguments: { rootPath: realWorkspace, action: 'create_file', targetRelPath: 'notes/demo.md' },
    });
    const readInitial = await client.callTool({
      name: 'app_read_file',
      arguments: { rootPath: realWorkspace, relPath: 'notes/demo.md' },
    });
    const baseHash = readInitial.structuredContent.hash;

    // 模拟 AI Agent 在外部修改磁盘文件
    await fs.writeFile(path.join(realWorkspace, 'notes/demo.md'), '# Edited by Agent\n', 'utf8');

    const statAfterExternal = await client.callTool({
      name: 'app_stat_file',
      arguments: { rootPath: realWorkspace, relPath: 'notes/demo.md' },
    });
    assert.equal(statAfterExternal.structuredContent.exists, true);
    assert.notEqual(statAfterExternal.structuredContent.hash, baseHash, 'stat 必须能感知外部文件哈希变化');

    const conflictSave = await client.callTool({
      name: 'app_write_file',
      arguments: {
        rootPath: realWorkspace,
        relPath: 'notes/demo.md',
        content: '# Edited by User\n',
        expectedHash: baseHash,
        force: false,
      },
    });
    const conflictData = conflictSave.structuredContent;
    assert.equal(conflictData.saved, false);
    assert.equal(conflictData.conflict, true, '外部变更后保存必须触发 conflict 提醒');
    assert.equal(conflictData.diskContent, '# Edited by Agent\n');
    const diskNow = await fs.readFile(path.join(realWorkspace, 'notes/demo.md'), 'utf8');
    assert.equal(diskNow, '# Edited by Agent\n', '冲突拦截不得覆盖磁盘文件');

    const forceSave = await client.callTool({
      name: 'app_write_file',
      arguments: {
        rootPath: realWorkspace,
        relPath: 'notes/demo.md',
        content: '# Force Saved\n',
        expectedHash: baseHash,
        force: true,
      },
    });
    assert.equal(forceSave.structuredContent.saved, true);

    await client.callTool({
      name: 'app_fs_mutate',
      arguments: {
        rootPath: realWorkspace,
        action: 'rename',
        targetRelPath: 'notes/demo.md',
        newRelPath: 'notes/renamed.md',
      },
    });
    await client.callTool({
      name: 'app_fs_mutate',
      arguments: { rootPath: realWorkspace, action: 'delete', targetRelPath: 'notes' },
    });

    const removeRecent = await client.callTool({
      name: 'app_remove_recent',
      arguments: { rootPath: realWorkspace },
    });
    assert.ok(!removeRecent.structuredContent.recentRoots.includes(realWorkspace));

    // 6. 测试越界路径安全拒绝
    const escapeRes = await client.callTool({
      name: 'app_read_file',
      arguments: { rootPath: realWorkspace, relPath: '../../etc/passwd' },
    });
    assert.equal(escapeRes.isError, true, '越界路径读取必须被安全拦截');

    console.log('✅ 所有 MCP 服务、单文件 HTML 与端到端冲突/CRUD 校验通过！');
  } finally {
    await client.close().catch(() => undefined);
    await fs.rm(tempBase, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ 校验失败:', err);
  process.exit(1);
});
