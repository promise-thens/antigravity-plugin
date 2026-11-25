import { execSync } from 'node:child_process';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const source = path.dirname(fileURLToPath(import.meta.url));
const [major, minor] = process.versions.node.split('.').map(Number);
const supportedNode = (major === 22 && minor >= 18) || (major === 24 && minor >= 11) || major > 24;
if (!supportedNode) {
  throw new Error('请使用 Node.js 22.18+（22.x）或 24.11+。');
}

// 命令本身是固定文本；含空格、中文的安装位置通过 cwd 和配置字段传递。
function run(command, cwd) {
  execSync(command, { cwd, stdio: 'inherit' });
}
execSync('codex plugin add --help', { stdio: 'ignore' });
const pnpmVersion = execSync('pnpm --version', { encoding: 'utf8' }).trim();
if (!pnpmVersion.startsWith('10.')) throw new Error('请安装 pnpm 10 后重试。');

const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const base = path.resolve(codexHome, 'dev-atlas');
const catalogPath = '.agents/plugins/marketplace.json';
const marketSource = path.join(source, 'marketplace');
const catalog = JSON.parse(await readFile(path.join(marketSource, catalogPath), 'utf8'));
const pluginPath = catalog.plugins[0].source.path;
const pluginSource = path.join(marketSource, pluginPath);
const manifest = JSON.parse(await readFile(path.join(pluginSource, '.codex-plugin/plugin.json'), 'utf8'));
// 分版本和 Node ABI 安装原生依赖，旧插件在升级期间仍可使用原有引擎。
const runtime = path.join(base, 'runtime', manifest.version, process.platform + '-' + process.arch + '-' + process.versions.modules);
await mkdir(runtime, { recursive: true });
await cp(path.join(source, 'runtime'), runtime, { recursive: true });
run('pnpm install --prod --frozen-lockfile', runtime);

// 本地市场保存在 Codex 数据目录内，安装完成后允许移动或删除解压包。
const market = path.join(base, 'marketplace');
const plugin = path.join(market, pluginPath);
await cp(pluginSource, plugin, { recursive: true });
const mcp = {
  mcpServers: {
    'dev-atlas': {
      command: process.execPath,
      args: ['./dist/server.mjs', '--data-dir=' + path.join(base, 'data')],
      cwd: '.',
      env: { DEV_ATLAS_GITNEXUS_DIR: path.join(runtime, 'node_modules', 'gitnexus') },
    },
  },
};
await writeFile(path.join(plugin, '.mcp.json'), JSON.stringify(mcp, null, 2) + '\n');
// 新版本的运行时和插件准备齐全后，再把本地市场指向它。
await mkdir(path.dirname(path.join(market, catalogPath)), { recursive: true });
await cp(path.join(marketSource, catalogPath), path.join(market, catalogPath));
run('codex plugin marketplace add .', market);
run('codex plugin add dev-atlas@dev-atlas-tools', market);
console.log('Dev Atlas 已安装。打开项目的新 Codex 对话，试试“用 Dev Atlas 查这个函数是谁调用的”。');
// 输出当前电脑上已安装的 CLI 路径，便于从纯终端为新项目建立索引。
const engineCli = path.join(runtime, 'node_modules/gitnexus/dist/cli/index.js');
console.log('首次建索引时，在目标项目根目录运行：');
console.log('node "' + engineCli + '" analyze --index-only');
