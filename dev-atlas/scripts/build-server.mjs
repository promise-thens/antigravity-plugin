import esbuild from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

// 将 MCP 服务端打包为单文件 ESM；gitnexus 及其原生 C++ 模块保持 external，运行时按路径动态加载
await esbuild.build({
  entryPoints: [path.join(rootDir, 'src/server/index.ts')],
  outfile: path.join(rootDir, 'dist/server.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  minify: false,
  sourcemap: false,
  external: [
    'gitnexus',
    'gitnexus/*',
    '@ladybugdb/core',
    'tree-sitter',
    'tree-sitter-*',
  ],
  banner: {
    js: [
      'import { createRequire as __createRequire } from "node:module";',
      'const require = __createRequire(import.meta.url);',
    ].join('\n'),
  },
});

console.log('已生成服务端构建产物：dist/server.mjs');
