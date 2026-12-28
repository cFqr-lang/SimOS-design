/**
 * 根工程 Vite 配置（01 维护，设计 §2.2、§9.2、§10.4）。
 * 以仓库根为前端工程根：入口 index.html 直接引用 04 的 src/ui/main.ts，
 * 跨包源码通过相对路径与别名直接编译，生产产物输出到仓库根 dist/（供 electron/main.cjs 加载）。
 * 合并为单树时 merge_mirror.mjs 会生成同结构的单树 vite.config.ts（@ui 指向 src/ui）。
 */
import { defineConfig } from 'vite';
import path from 'node:path';

const projectRoot = import.meta.dirname;

export default defineConfig({
  root: projectRoot,
  base: './',
  server: {
    fs: { allow: [projectRoot] },
  },
  resolve: {
    alias: {
      '@core': path.resolve(projectRoot, '01_组长_架构与内核', 'src/core'),
      '@ui': path.resolve(projectRoot, '04_成员_设备世界与可视化', 'src', 'ui'),
      '@world': path.resolve(projectRoot, '01_组长_架构与内核', 'src/world'),
    },
  },
  build: {
    outDir: path.resolve(projectRoot, 'dist'),
    emptyOutDir: true,
  },
});
