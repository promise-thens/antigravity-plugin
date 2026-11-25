import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(__dirname, '..');
const installDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'dev-atlas');

/** 拷贝单个文件到目标位置并可选设置可执行权限 */
async function copyFileEnsureDir(src, dest, mode) {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.copyFile(src, dest);
  if (mode !== undefined) {
    await fs.chmod(dest, mode);
  }
}

/**
 * 为已安装插件链接运行时 node_modules（供动态加载内嵌 gitnexus 引擎使用）。
 */
async function linkRuntimeNodeModules() {
  const localNodeModules = path.join(projectDir, 'node_modules');
  const destNodeModules = path.join(installDir, 'node_modules');

  await fs.rm(destNodeModules, { recursive: true, force: true }).catch(() => undefined);

  const localGitNexus = path.join(localNodeModules, 'gitnexus', 'dist', 'cli', 'index.js');
  const hasLocal = await fs
    .access(localGitNexus)
    .then(() => true)
    .catch(() => false);

  if (hasLocal) {
    await fs.symlink(localNodeModules, destNodeModules, 'dir');
    console.log(`已关联插件运行时依赖：${destNodeModules} -> ${localNodeModules}`);
    return;
  }

  console.warn('⚠️ 未在 dev-atlas/node_modules 中找到 gitnexus，请先执行 pnpm install');
}

async function main() {
  const required = [
    path.join(projectDir, 'dist', 'app.html'),
    path.join(projectDir, 'dist', 'server.mjs'),
  ];
  for (const file of required) {
    try {
      await fs.access(file);
    } catch {
      throw new Error(`缺少构建产物 ${file}，请先执行 pnpm run build`);
    }
  }

  await fs.mkdir(installDir, { recursive: true });

  await copyFileEnsureDir(
    path.join(projectDir, 'plugin', 'plugin.json'),
    path.join(installDir, 'plugin.json'),
  );
  await copyFileEnsureDir(
    path.join(projectDir, 'plugin', 'mcp_config.json'),
    path.join(installDir, 'mcp_config.json'),
  );
  await copyFileEnsureDir(
    path.join(projectDir, 'plugin', 'hooks.json'),
    path.join(installDir, 'hooks.json'),
  );
  await copyFileEnsureDir(
    path.join(projectDir, 'plugin', 'README.md'),
    path.join(installDir, 'README.md'),
  );
  await copyFileEnsureDir(
    path.join(projectDir, 'plugin', 'assets', 'logo.svg'),
    path.join(installDir, 'assets', 'logo.svg'),
  );
  // 将插件自带的技能一起安装，让宿主能在新对话中发现它们。
  await fs.cp(path.join(projectDir, 'plugin', 'skills'), path.join(installDir, 'skills'), {
    recursive: true,
  });
  await copyFileEnsureDir(
    path.join(projectDir, 'plugin', 'bin', 'start-server.sh'),
    path.join(installDir, 'bin', 'start-server.sh'),
    0o755,
  );
  await copyFileEnsureDir(
    path.join(projectDir, 'plugin', 'bin', 'track-workspace.sh'),
    path.join(installDir, 'bin', 'track-workspace.sh'),
    0o755,
  );
  await copyFileEnsureDir(
    path.join(projectDir, 'dist', 'server.mjs'),
    path.join(installDir, 'dist', 'server.mjs'),
  );
  await copyFileEnsureDir(
    path.join(projectDir, 'dist', 'app.html'),
    path.join(installDir, 'dist', 'app.html'),
  );

  await linkRuntimeNodeModules();

  console.log(`Dev Atlas 插件已安装到：${installDir}`);
}

await main();
