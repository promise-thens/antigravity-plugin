import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(await readFile(path.join(project, 'package.json'), 'utf8'));
const stage = await mkdtemp(path.join(os.tmpdir(), 'dev-atlas-codex-'));
const name = 'dev-atlas-codex-' + pkg.version;
const bundle = path.join(stage, name);
const market = path.join(bundle, 'marketplace');
const pluginPath = './plugins/dev-atlas-' + pkg.version;
const plugin = path.join(market, pluginPath);
const runtime = path.join(bundle, 'runtime');

async function writeJson(file, data) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data, null, 2) + '\n');
}

try {
  // 只打包两个宿主共享的发布产物和技能，市场文件使用可移植的相对路径。
  await mkdir(path.join(plugin, 'dist'), { recursive: true });
  for (const file of ['app.html', 'server.mjs']) {
    await cp(path.join(project, 'dist', file), path.join(plugin, 'dist', file));
  }
  await cp(path.join(project, 'plugin/skills'), path.join(plugin, 'skills'), { recursive: true });
  await cp(path.join(project, 'codex'), bundle, { recursive: true });
  await writeJson(path.join(market, '.agents/plugins/marketplace.json'), {
    name: 'dev-atlas-tools', interface: { displayName: 'Dev Atlas' },
    plugins: [{ name: pkg.name, source: { source: 'local', path: pluginPath },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' }],
  });
  await writeJson(path.join(plugin, '.codex-plugin/plugin.json'), {
    name: pkg.name, version: pkg.version, description: pkg.description,
    skills: './skills/', mcpServers: './.mcp.json',
    interface: { displayName: 'Dev Atlas', shortDescription: '查找代码、追踪调用与整理业务路线',
      category: 'Productivity', defaultPrompt: ['查找当前项目的函数调用方', '打开 Dev Atlas 工作台'] },
  });

  // 复用项目锁文件中的确切引擎依赖，交给目标平台安装自己的原生模块。
  await writeJson(path.join(runtime, 'package.json'), {
    name: 'dev-atlas-engine', private: true, dependencies: { gitnexus: pkg.dependencies.gitnexus },
    pnpm: pkg.pnpm,
  });
  await cp(path.join(project, 'pnpm-lock.yaml'), path.join(runtime, 'pnpm-lock.yaml'));
  execFileSync('pnpm', ['install', '--lockfile-only', '--offline', '--ignore-scripts'], { cwd: runtime, stdio: 'inherit' });
  const distDir = path.join(project, 'dist');
  // 生成新压缩包前清理 dist 目录下历史 dev-atlas-codex-*.zip 旧包，避免版本堆积
  await mkdir(distDir, { recursive: true });
  for (const entry of await readdir(distDir)) {
    if (entry.startsWith('dev-atlas-codex-') && entry.endsWith('.zip')) {
      await rm(path.join(distDir, entry), { force: true });
    }
  }

  const archive = path.join(distDir, name + '.zip');
  // 每次生成全新的归档，避免 zip 更新模式残留上个版本的文件。
  const stagedZip = path.join(stage, name + '.zip');
  execFileSync('zip', ['-q', '-r', stagedZip, name], { cwd: stage });
  await cp(stagedZip, archive);
  console.log(archive);
} finally {
  await rm(stage, { recursive: true, force: true });
}
