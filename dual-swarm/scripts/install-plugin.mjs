import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Dual Swarm 原生纯 Skill 插件安装脚本（零第三方依赖）
 * 职责：清理安装目录中遗留的旧版 MCP/前端文件，再把纯 Skill 插件清单、图标与技能复制到本地插件目录。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(__dirname, '..');
// 支持通过环境变量 DUAL_SWARM_INSTALL_DIR 覆盖安装路径，方便隔离验证
const installDir =
  process.env.DUAL_SWARM_INSTALL_DIR?.trim() ||
  path.join(os.homedir(), '.gemini', 'config', 'plugins', 'dual-swarm');

/** 需要从旧版安装目录中彻底清除的废弃条目 */
const LEGACY_ENTRIES = ['mcp_config.json', 'hooks.json', 'bin', 'dist', 'node_modules'];

/** 拷贝单个文件到目标位置，自动创建父目录 */
async function copyFileEnsureDir(src, dest) {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.copyFile(src, dest);
}

/** 清理旧版残留并安装纯 Skill 插件目录 */
async function main() {
  await fs.mkdir(installDir, { recursive: true });

  // 1. 清除旧版 MCP Server 与前端打包残留，避免宿主继续拉起废弃服务或钩子
  for (const entry of LEGACY_ENTRIES) {
    await fs.rm(path.join(installDir, entry), { recursive: true, force: true });
  }
  // 重置 skills 目录避免残留历史文件
  await fs.rm(path.join(installDir, 'skills'), { recursive: true, force: true });

  // 2. 复制纯 Skill 插件文件
  await copyFileEnsureDir(
    path.join(projectDir, 'plugin', 'plugin.json'),
    path.join(installDir, 'plugin.json'),
  );
  await copyFileEnsureDir(
    path.join(projectDir, 'plugin', 'README.md'),
    path.join(installDir, 'README.md'),
  );
  await copyFileEnsureDir(
    path.join(projectDir, 'plugin', 'assets', 'logo.svg'),
    path.join(installDir, 'assets', 'logo.svg'),
  );
  await fs.cp(path.join(projectDir, 'plugin', 'skills'), path.join(installDir, 'skills'), {
    recursive: true,
  });

  console.log(`Dual Swarm（纯 Skill 版）已安装到：${installDir}`);
}

await main();
