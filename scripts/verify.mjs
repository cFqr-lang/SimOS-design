/**
 * 一键验证门禁（根目录 `npm run verify` 或直接 `node scripts/verify.mjs`）：
 * 依次执行：① 边界 AST 检查 ② 全量 tsc --noEmit ③ Vitest 全量测试 ④ Vite 生产构建。
 * 同时兼容根目录四包拆分布局与合并后的单树布局（如 Docker /work），所有路径锚定脚本所在根目录。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nm = path.join(rootDir, 'node_modules');
const isMirrorLayout = fs.existsSync(path.join(rootDir, '01_组长_架构与内核', 'src'));

const testDirs = isMirrorLayout
  ? [
      path.join(rootDir, '01_组长_架构与内核', 'tests'),
      path.join(rootDir, '02_成员_进程线程与调度', 'tests'),
      path.join(rootDir, '03_成员_内存管理与寿命策略', 'tests'),
      path.join(rootDir, '04_成员_设备世界与可视化', 'tests'),
    ]
  : [path.join(rootDir, 'tests')];

const steps = [
  {
    title: '边界与公平性 AST 检查（check_boundaries.mjs）',
    command: process.execPath,
    args: [path.join(rootDir, 'scripts', 'check_boundaries.mjs')],
  },
  {
    title: 'TypeScript 全量类型检查（tsc --noEmit）',
    command: process.execPath,
    args: [path.join(nm, 'typescript', 'bin', 'tsc'), '-p', path.join(rootDir, 'tsconfig.json'), '--noEmit'],
  },
  {
    title: isMirrorLayout ? 'Vitest 全量测试（01–04 四包 tests）' : 'Vitest 全量测试（合并单树 tests）',
    command: process.execPath,
    args: [path.join(nm, 'vitest', 'vitest.mjs'), 'run', '--root', rootDir, ...testDirs],
  },
  {
    title: 'Vite 生产构建（vite build）',
    command: process.execPath,
    args: [path.join(nm, 'vite', 'bin', 'vite.js'), 'build', '--config', path.join(rootDir, 'vite.config.ts')],
  },
];

const startedAt = Date.now();
for (let i = 0; i < steps.length; i += 1) {
  const step = steps[i];
  console.log(`\n========== [${i + 1}/${steps.length}] ${step.title} ==========`);
  const result = spawnSync(step.command, step.args, {
    cwd: rootDir,
    stdio: 'inherit',
    shell: false,
    env: { ...process.env },
  });
  if (result.error) {
    console.error(`[verify] 步骤启动失败：${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`\n[verify] ❌ 门禁未通过：第 ${i + 1} 步「${step.title}」退出码 ${result.status ?? result.signal}。`);
    process.exit(result.status || 1);
  }
  console.log(`[verify] ✅ 第 ${i + 1} 步通过。`);
}

console.log('\n========================================');
console.log(`[verify] 🎉 全部门禁全绿：边界检查、类型检查、单元/集成测试、Vite 构建全部通过！（总耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s）`);
console.log('========================================');
