/**
 * 一键验证门禁（不依赖根 package.json scripts，直接用 node 执行）：
 *   node 01_组长_架构与内核/scripts/verify.mjs
 * 依次执行：① 四包边界 AST 检查 ② 跨包全量 tsc --noEmit ③ 四包 vitest run ④ vite build。
 * 所有路径锚定 import.meta.url 与上级 node_modules，失败立即退出非 0。
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 所有路径锚定脚本所在位置：leaderDir 为 01 组长目录，repoRoot 为其上级仓库根，nm 指向上级共享依赖目录。
const leaderDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(leaderDir, '..');
const nm = path.join(repoRoot, 'node_modules');

// 四步质量门禁定义：统一用 process.execPath（当前正在运行的 Node 可执行文件）直接执行各工具的 JS 入口脚本。
// 这样既不依赖系统 PATH 中的 node/npx 版本一致，也避开 Windows 下 .cmd 包装脚本与中文路径的引号转义问题。
const steps = [
  {
    // 第 1 步：先做最快的 AST 边界与公平性静态门禁（无外部依赖编译开销）。
    title: '边界与公平性 AST 检查（check_boundaries.mjs）',
    command: process.execPath,
    args: [path.join(leaderDir, 'scripts', 'check_boundaries.mjs')],
  },
  {
    // 第 2 步：只做类型检查不产出文件（--noEmit），校验全量 TS 类型契约。
    title: 'TypeScript 全量类型检查（tsc -p tsconfig.json --noEmit）',
    command: process.execPath,
    args: [path.join(nm, 'typescript', 'bin', 'tsc'), '-p', path.join(leaderDir, 'tsconfig.json'), '--noEmit'],
  },
  {
    // 第 3 步：以仓库根为 Vitest root 一次跑齐 01/02/03/04 四个工作包的全部测试目录。
    title: 'Vitest 全量测试（01–04 四包 tests）',
    command: process.execPath,
    args: [
      path.join(nm, 'vitest', 'vitest.mjs'),
      'run',
      '--root', repoRoot,
      path.join(leaderDir, 'tests'),
      path.join(repoRoot, '02_成员_进程线程与调度', 'tests'),
      path.join(repoRoot, '03_成员_内存管理与寿命策略', 'tests'),
      path.join(repoRoot, '04_成员_设备世界与可视化', 'tests'),
    ],
  },
  {
    // 第 4 步：显式指定 01 目录下的 vite.config.ts 做生产构建，验证打包与前端资源引用无误。
    title: 'Vite 生产构建（vite build）',
    command: process.execPath,
    args: [path.join(nm, 'vite', 'bin', 'vite.js'), 'build', '--config', path.join(leaderDir, 'vite.config.ts')],
  },
];

const startedAt = Date.now();
for (let i = 0; i < steps.length; i += 1) {
  const step = steps[i];
  console.log(`\n========== [${i + 1}/${steps.length}] ${step.title} ==========`);
  // 同步阻塞执行当前步骤：stdio 继承让子进程输出实时直通终端，shell:false 原样传递参数数组不经 shell 二次解析。
  // cwd 固定为 leaderDir，使 tsc/vitest/vite 读取配置与相对路径时行为一致。
  const result = spawnSync(step.command, step.args, {
    cwd: leaderDir,
    stdio: 'inherit',
    shell: false,
    env: { ...process.env },
  });
  // result.error 非空表示子进程根本没能启动（如可执行文件不存在或权限不足），直接以 1 退出。
  if (result.error) {
    console.error(`[verify] 步骤启动失败：${result.error.message}`);
    process.exit(1);
  }
  // 子进程退出码非 0（含被信号杀死导致 status 为 null 的情况）立即中断后续门禁并透传失败码。
  if (result.status !== 0) {
    console.error(`\n[verify] ❌ 门禁未通过：第 ${i + 1} 步「${step.title}」退出码 ${result.status ?? result.signal}。`);
    process.exit(result.status || 1);
  }
  console.log(`[verify] ✅ 第 ${i + 1} 步通过。`);
}

console.log(`\n========================================`);
console.log(`[verify] 🎉 全部门禁全绿：边界检查、类型检查、单元/集成测试、Vite 构建全部通过！（总耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s）`);
console.log(`========================================`);
