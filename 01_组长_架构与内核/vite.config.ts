/**
 * 组长工作区的 Vite 配置。
 *
 * 该配置以当前组长目录为独立前端工程根目录，依赖仍从仓库根目录
 * node_modules 向上解析。Electron 生产模式加载同目录下的 dist/index.html。
 */
import { defineConfig } from 'vite';
import path from 'node:path';

// 根目录 package.json 声明 type=module，使用 ESM 原生目录变量避免 __dirname 兼容警告。
const leaderDir = import.meta.dirname;
// 仓库根目录（01 的上级），跨包源码位于同级的 02/03/04 目录下。
const repoRoot = path.resolve(leaderDir, '..');

export default defineConfig({
  root: leaderDir,
  base: './',
  // 允许开发服务器向浏览器提供仓库根目录下其他工作包（如 04/src/ui）的源码模块。
  server: {
    fs: { allow: [repoRoot] },
  },
  resolve: {
    alias: {
      '@core': path.resolve(leaderDir, 'src/core'),
      '@ui': path.resolve(repoRoot, '04_成员_设备世界与可视化', 'src', 'ui'),
      '@world': path.resolve(leaderDir, 'src/world'),
    },
  },
  build: {
    outDir: path.resolve(leaderDir, 'dist'),
    emptyOutDir: true,
  },
});
