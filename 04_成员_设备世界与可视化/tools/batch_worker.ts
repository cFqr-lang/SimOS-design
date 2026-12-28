/**
 * worker_threads 子工作线程入口（设计 §8.3）。
 * 每个 worker 独立运行分派给它的 ExperimentJob 批次，内部 new Kernel，零共享可变状态。
 * G5_ORACLE 组的 decideAllocationOverride 在本文件（tools/ 内）构造后传给 runExperimentJob。
 */
import { parentPort, workerData, isMainThread } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { runExperimentJob, resolveKernelGroup, type ExperimentJobInput } from '../../01_组长_架构与内核/src/world/batch_entry';
import type { ExperimentRow } from '../../01_组长_架构与内核/src/world/batch_types';
import { createG5AllocationOverride } from '../../03_成员_内存管理与寿命策略/tools/g5_bridge';

// 主线程通过 new Worker(..., { workerData }) 一次性注入的分片输入数据结构。
export interface BatchWorkerData {
  // 当前 worker 负责执行的任务分片，分片内逐局串行推进。
  jobs: ExperimentJobInput[];
  // CLI --ticks 指定时的默认 tick 覆盖值；仅在单局未显式写 ticks 时补齐。
  defaultTicks?: number;
}

// worker 回传给主线程的消息协议：单局进度、整批完成结果、异常文本三类。
export type BatchWorkerMessage =
  | { type: 'progress' }
  | { type: 'done'; rows: ExperimentRow[]; durationsMs: number[] }
  | { type: 'error'; message: string };

// 依据任务所属组构造选区覆盖回调；先知寿命档回调只能在实验层 tools/ 内构造。
function buildJobOverride(job: ExperimentJobInput): Parameters<typeof runExperimentJob>[1] {
  // 非先知参考组不注入覆盖，走内核原生策略路由，保证对照组纯净。
  if (!job.groupId.startsWith('G5_ORACLE')) return undefined;
  // 先按组名解析实际生效的 K 配置，避免直接用未归一化的 job.kConfig。
  const kConfig = resolveKernelGroup(job.groupId, job.kConfig).kConfig;
  // T1/T2/T3 属进程线程形态专项，寿命计划区间以 S2 代表区间近似供先知参考。
  const scene = job.scenarioId === 'T1' || job.scenarioId === 'T2' || job.scenarioId === 'T3' ? 'S2' : job.scenarioId;
  return createG5AllocationOverride(scene, kConfig);
}

// 在当前 worker 内逐局串行执行分片任务，收集指标行与每局独立耗时。
function runBatchInWorker(data: BatchWorkerData): { rows: ExperimentRow[]; durationsMs: number[] } {
  const rows: ExperimentRow[] = [];
  const durationsMs: number[] = [];
  for (const job of data.jobs) {
    // 仅在任务自身未指定 ticks 且主线程下发了 defaultTicks 时才补写，不覆盖任务显式配置。
    const effectiveJob: ExperimentJobInput = data.defaultTicks !== undefined && job.ticks === undefined
      ? { ...job, ticks: data.defaultTicks }
      : job;
    // 用 perf_hooks 单调时钟计量单局耗时，避免系统时间回拨影响校准折算。
    const start = performance.now();
    const row = runExperimentJob(effectiveJob, buildJobOverride(effectiveJob));
    durationsMs.push(performance.now() - start);
    rows.push(row);
    // 每完成一局立即上报一次进度，主线程据此汇总百分比而不必等整批结束。
    parentPort?.postMessage({ type: 'progress' } satisfies BatchWorkerMessage);
  }
  return { rows, durationsMs };
}

// 仅在真正作为 worker 子线程加载时执行批次；主线程 import 本文件的类型定义时不会误触发跑批。
if (!isMainThread && parentPort) {
  try {
    // 执行本分片全部任务并一次性回传完整结果行与耗时数组。
    const out = runBatchInWorker(workerData as BatchWorkerData);
    parentPort.postMessage({ type: 'done', rows: out.rows, durationsMs: out.durationsMs } satisfies BatchWorkerMessage);
  } catch (err: unknown) {
    // 捕获任意抛错并转成可读堆栈文本发回主线程，同时置非 0 退出码触发兜底拒绝。
    const message = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
    parentPort.postMessage({ type: 'error', message } satisfies BatchWorkerMessage);
    process.exitCode = 1;
  }
}
