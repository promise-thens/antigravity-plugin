import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(__dirname, '..');
const installDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'lite-editor');

/** 将构建产物和插件静态模板精简拷贝到 ~/.gemini/config/plugins/lite-editor/ */
async function copyFileEnsureDir(src, dest, mode) {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.copyFile(src, dest);
  if (mode !== undefined) {
    await fs.chmod(dest, mode);
  }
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

  console.log(`Lite Editor 插件已安装到：${installDir}`);
}

await main();
