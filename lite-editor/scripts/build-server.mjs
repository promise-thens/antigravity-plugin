import esbuild from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

// 将 MCP 服务端打包为单文件 ESM，避免安装目录携带庞大的 node_modules
await esbuild.build({
  entryPoints: [path.join(rootDir, 'src/server/index.ts')],
  outfile: path.join(rootDir, 'dist/server.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  minify: false,
  sourcemap: false,
  // 兼容部分依赖包内部对 require() 或 __dirname 的调用
  banner: {
    js: [
      'import { createRequire as __createRequire } from "node:module";',
      'const require = __createRequire(import.meta.url);',
    ].join('\n'),
  },
});

console.log('已生成单文件服务端：dist/server.mjs');
