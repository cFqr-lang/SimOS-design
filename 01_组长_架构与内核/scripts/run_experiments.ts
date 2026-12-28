/**
 * 组长工作区无头实验运行器。
 *
 * 该入口先按 seed 生成固定任务清单，再执行每个批次。结果按 seed 排序后
 * 输出 CSV，避免并行完成顺序影响最终文件。正式 worker_threads 接入时，
 * worker 只需要复用 runBatch，不能复制 Kernel 逻辑。
 */
import fs from 'node:fs';
import path from 'node:path';
import { runBatch } from '../src/world/batch_entry';

function readSeeds(argv: string[]): number[] {
  // 命令行参数只影响实验任务清单，不改变单局 Kernel 的确定性逻辑。
  const index = argv.indexOf('--seeds');
  const count = index >= 0 ? Number(argv[index + 1]) : 3;
  if (!Number.isInteger(count) || count <= 0 || count > 10000) throw new Error('--seeds 必须是 1 到 10000 的整数');
  return Array.from({ length: count }, (_, offset) => 20261227 + offset);
}

const seeds = readSeeds(process.argv.slice(2));
// 结果先独立计算，再排序输出，避免并行完成顺序污染 CSV。
const rows = seeds.map((seed) => runBatch(seed, 10000)).sort((left, right) => left.seed - right.seed);
const header = 'seed,ticks,fingerprint,allocCount,freeCount,oomRejectCount,invariantErrors';
const lines = rows.map((row) => [
  row.seed, row.ticks, row.fingerprint, row.metrics.allocCount, row.metrics.freeCount,
  row.metrics.oomRejectCount, JSON.stringify(row.invariantErrors.join('|')),
].join(','));
const outputDir = path.resolve(process.cwd(), '01_组长_架构与内核', 'reports', 'generated');
fs.mkdirSync(outputDir, { recursive: true });
const output = path.join(outputDir, 'summary.csv');
fs.writeFileSync(output, [header, ...lines].join('\n') + '\n', 'utf8');
console.log(JSON.stringify({ output, rows: rows.length }));
