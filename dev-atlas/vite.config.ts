import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 将前端打包为满足 Antigravity default-src 'none' 严格 CSP 的单文件 HTML（输出 dist/app.html）
export default defineConfig({
  root: path.resolve(__dirname, 'src/web'),
  plugins: [viteSingleFile()],
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: false,
    assetsInlineLimit: Number.MAX_SAFE_INTEGER,
    cssCodeSplit: false,
    minify: 'esbuild',
    rollupOptions: {
      input: {
        app: path.resolve(__dirname, 'src/web/app.html'),
      },
    },
  },
});
