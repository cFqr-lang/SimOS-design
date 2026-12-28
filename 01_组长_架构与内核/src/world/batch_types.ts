/** 无头批处理与自检共享契约（`batch_entry.ts`、`tools/run_experiments.ts` 与 UI 共同使用）。 */
import type { KernelOptions, MetricsSnapshot, PolicySwitches } from '../core/types';
import type { ScenarioId } from '../../../04_成员_设备世界与可视化/src/world/scenario_types';

// runBatch 单局运行参数：所有可选项均有确定默认值，保证相同入参逐字节可复现。
export interface RunBatchOptions {
  seed: number;
  ticks?: number; // 默认 20000
  scenarioId?: ScenarioId; // 默认 'S1'
  groupId?: string; // PolicyGroupId 或 'G4_K2' / 'G4_K5'，默认 'G4_OURS'
  // 寿命区域粒度 K（2 / 3 / 5 区配置），不传时按组名解析。
  kConfig?: 2 | 3 | 5;
  cpuCount?: number;
  schedulerAlgorithm?: 'RR' | 'PRIORITY';
  // 策略开关子集覆盖（用于 A1~A5 消融实验，仅打开/关闭指定开关而不改整组身份）。
  policySwitches?: Partial<PolicySwitches>;
  backgroundDaemons?: boolean;
  lwpN?: number; // T3 静态 LWP 数
  t1Model?: 'KLT' | 'ULT' | 'LWP' | 'FIBER'; // T1 16 执行流承载夹具
  decideAllocationOverride?: KernelOptions['decideAllocationOverride']; // 由 tools/ 的 G5 包装层注入
  samplePhaseTrace?: boolean; // S6 时每 1 tick 采样 SITE_S6_BIZ lifeClass 与 behaviorTag
}

// 矩阵实验单任务描述：由实验矩阵展开得到，可跨 worker_threads 结构化克隆传输。
export interface ExperimentJob {
  groupId: string;
  scenarioId: ScenarioId | 'T1' | 'T2' | 'T3';
  seed: number;
  ticks?: number;
  kConfig?: 2 | 3 | 5;
  schedulerAlgorithm?: 'RR' | 'PRIORITY';
  cpuCount?: number;
  variantTag?: string; // T1 的模型名、T2 调度名、T3 的 N=2/N=4 或 K=2/K=5
  lwpN?: number;
  t1Model?: 'KLT' | 'ULT' | 'LWP' | 'FIBER';
}

// 矩阵实验输出扁平行：7 个标识列（含排序兜底 variantTag 与指纹）+ 41 项指标（durationTicks 显式列出，其余 40 项交叉并入），共 48 列。
export type ExperimentRow = {
  groupId: string;
  scenarioId: string;
  seed: number;
  variantTag: string;
  kConfig: number;
  schedulerAlgorithm: string;
  run_fingerprint: string;
  durationTicks: number;
} & Omit<MetricsSnapshot, 'durationTicks'>;

// runBatch 返回结构：除期末指标快照与指纹外，附带不变量自检结果与可选相位轨迹。
export interface BatchResult {
  seed: number;
  ticks: number;
  fingerprint: string; // 16 位十六进制双 FNV-1a
  run_fingerprint: string;
  metrics: MetricsSnapshot;
  // kernel.verify() 深度不变量检查发现的错误列表（空数组表示全部通过）。
  invariantErrors: string[];
  // 仅 S6 或显式要求 samplePhaseTrace 时附带逐 tick 寿命档与行为标签轨迹。
  phaseTrace?: Array<{ tick: number; lifeClass: string; behaviorTag: string }>;
}
