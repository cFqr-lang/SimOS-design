/**
 * 无头批处理入口的组长侧最小实现。
 *
 * 每个批次创建独立 Kernel，不共享可变状态。调用方可以在 worker_threads
 * 中并行执行 runBatch，最后按 seed 排序结果以保证 CSV 和指纹稳定。
 */
import { Kernel, createKernel } from '../core/kernel';
import type { KernelOptions, PlannedBatch } from '../core/types';

export interface BatchResult {
  seed: number;
  ticks: number;
  fingerprint: string;
  metrics: ReturnType<Kernel['snapshot']>['metrics'];
  invariantErrors: string[];
}

export function runBatch(seed: number, ticks: number, options: Omit<KernelOptions, 'rootSeed'> = {}): BatchResult {
  // 每个 seed 都创建独立 Kernel，worker 并行时不会共享可变状态。
  const kernel = createKernel({ ...options, rootSeed: seed });
  // 批处理至少建立一个调度实体，保证 Kernel 路径与桌面模式同源。
  kernel.createProcess('batch-root', 1, 4);
  kernel.step(ticks);
  const snapshot = kernel.snapshot();
  // 实验结果必须同时保存不变量检查结果，不能只输出业务指标。
  const invariantErrors = kernel.verify();
  const fingerprint = fingerprintSnapshot(snapshot);
  return { seed, ticks, fingerprint, metrics: snapshot.metrics, invariantErrors };
}

export function fingerprintSnapshot(snapshot: ReturnType<Kernel['snapshot']>): string {
  // 指纹字段按固定顺序排列，避免对象属性顺序或 Map 遍历顺序影响结果。
  const values = [
    snapshot.tick,
    snapshot.memory.freePoolFrames,
    snapshot.metrics.allocCount,
    snapshot.metrics.freeCount,
    snapshot.metrics.oomRejectCount,
    ...Array.from(snapshot.memory.owner),
    ...Array.from(snapshot.memory.zoneIndex),
  ];
  let hash = 2166136261;
  for (const value of values) {
    // FNV-1a 使用 Math.imul 保证 32 位乘法不经过浮点精度损失。
    hash ^= Number(value) >>> 0;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function runPlannedBatches(batches: PlannedBatch[], seed: number): BatchResult[] {
  // 先按计划 tick 排序，再用稳定 index 派生批次 seed。
  return batches
    .slice()
    .sort((left, right) => left.tick - right.tick)
    .map((batch, index) => runBatch(seed + index, batch.tick));
}
