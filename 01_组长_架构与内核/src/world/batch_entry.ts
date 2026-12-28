/**
 * 无头批处理入口（设计 §8.2、§8.3、§8.4）。
 *
 * 每次运行创建独立 Kernel 实例，不共享任何可变状态，可在 worker_threads 中并行调用。
 * S6 相位翻转滞后严格在评测外层离线计算（不传入 policy/）：
 *   t_switch=5000 目标 FAST、t_switch=12000 目标 SLOW，
 *   在 t ∈ [t_switch, durationTicks-100] 内找首个连续 [t, t+99] 100 个采样点全等于目标档的 t_stable。
 * 本文件位于 src/world/，严禁 import oracle_policy；G5 覆盖函数由 tools/ 外层构造后作为参数传入。
 */
import { Kernel } from '../core/kernel';
import type { KernelOptions, MetricsSnapshot, PolicySwitches } from '../core/types';
import { SCENARIO_IDS, type ScenarioId } from '../../../04_成员_设备世界与可视化/src/world/scenario_types';
import { buildScenarioPlan } from '../../../04_成员_设备世界与可视化/src/world/scenarios';
import { computeRunFingerprint } from './fingerprint';
import { SITE_S6_BIZ } from '../../../04_成员_设备世界与可视化/src/world/templates';
import type {
  BatchResult, ExperimentJob, ExperimentRow, RunBatchOptions,
} from './batch_types';

export type { BatchResult, ExperimentJob, ExperimentRow, RunBatchOptions } from './batch_types';

/** 矩阵 JSON/CLI 入参兼容类型：ExperimentJob 已声明 ScenarioId | 'T1' | 'T2' | 'T3'，此处放宽到 string 以兼容外部原始配置解析。 */
export type ExperimentJobInput = Omit<ExperimentJob, 'scenarioId'> & { scenarioId: string };

/** 旧三参签名的可选项（向后兼容早期 determinism 测试与 UI 调用）。 */
export type LegacyBatchOptions = Partial<Omit<RunBatchOptions, 'seed'>>;

/** MetricsSnapshot 全部 41 个数值字段的固定顺序（CSV 列序与汇总顺序唯一来源）。 */
export const METRIC_KEYS: readonly (keyof MetricsSnapshot)[] = [
  // 实际推进时长与公共空闲页池容量、时间平均空闲率、池空时间占比。
  'durationTicks',
  'freePoolFrames',
  'avgFreePoolPermille',
  'poolEmptyTimePermille',
  // 申请准入率、宏观 OOM 拒绝总数，以及按小/大对象拆分的初始饥饿与 OOM 计数。
  'admissionRatePermille',
  'oomRejectCount',
  'initialStarveCount',
  'initialStarveSmall',
  'initialStarveBig',
  'oomRejectSmall',
  'oomRejectBig',
  // 完成执行流数与正常释放块数（与碎片指标配对，防“少放块显干净”偏差）。
  'completedTaskCount',
  'blocksFreedCount',
  // 平均滞留字节、单位正常释放块的滞留代价（碎片核心指标）。
  'meanStrandedBytes',
  'strandedByteTicksPerFreedBlock',
  // S6 两次相位翻转滞后及均值（非 S6 场景保持 -1）。
  'phaseFlipLag1Ticks',
  'phaseFlipLag2Ticks',
  'phaseFlipLagMeanTicks',
  // 时间加权滞留浪费率、半满页滞留率、尺寸取整浪费字节。
  'strandedWastePermille',
  'retainedPagePermille',
  'sizeRoundingWasteBytes',
  // Slab 整片腾空与页回收次数，以及合并腾空搬移槽数与所耗 CPU 微步。
  'slabPagesRecycled',
  'pageRecycleCount',
  'movedSlots',
  'compactCpuTicksSpent',
  // 内核态与用户态（ULT/协程）切换次数，以及内核债务累计。
  'contextSwitchCount',
  'ultSwitchCount',
  'kernelDebtTicksTotal',
  // 载体阻塞连带停滞 tick、跨线程释放次数与中断次数。
  'carrierBlockCascadeTicks',
  'crossThreadFreeCount',
  'interruptCount',
  // 实时截止期违约、异常持锁退出、非法释放与非法锁操作计数（正确性哨兵指标）。
  'deadlineMissCount',
  'abnormalLockExitCount',
  'invalidFreeCount',
  'invalidLockOpCount',
  // 内核栈占用片数、内核共享页数、忙释放计数与基础设施池栈页片数。
  'kernelStackPagesUsed',
  'kernelSharedPageCount',
  'busyFreeCount',
  'stackPagesInInfrastructurePool',
  // 派生因栈/资源不足重试累计 tick 与期末仍在排队未建流的任务数。
  'spawnStarveRetryTicks',
  'spawnPendingAtEnd',
] as const;

// 编译期穷尽性证明工具：T 与 U 互为子集时结果为 true，否则为 never。
type ExpectExactUnion<T, U> = [T] extends [U] ? ([U] extends [T] ? true : never) : never;
// 若 METRIC_KEYS 漏掉或多写了 MetricsSnapshot 的任何字段，此处把 true 赋给 never 会立即触发 tsc 编译报错。
const METRIC_KEYS_EXHAUSTIVE: ExpectExactUnion<typeof METRIC_KEYS[number], keyof MetricsSnapshot> = true;
// 仅消除未使用变量告警，不产生任何运行期副作用。
void METRIC_KEYS_EXHAUSTIVE;

export function isScenarioId(value: string): value is ScenarioId {
  // 类型守卫：检查字符串是否在 SCENARIO_IDS 白名单内，收窄 string 为 ScenarioId。
  return (SCENARIO_IDS as readonly string[]).includes(value);
}

export function normalizeT1Model(raw: string | undefined): 'KLT' | 'ULT' | 'LWP' | 'FIBER' {
  // 空值默认 KLT，其余统一转大写做大小写不敏感解析。
  const upper = (raw ?? 'KLT').toUpperCase();
  // 四种合法承载模型原样返回大写规范形式；其余输入立即抛错避免静默跑错夹具。
  if (upper === 'KLT' || upper === 'ULT' || upper === 'LWP' || upper === 'FIBER') return upper;
  throw new Error(`未知 T1 承载模型 "${raw}"（应为 KLT/ULT/LWP/FIBER）`);
}

/** 把 CSV/矩阵组名映射到内核 policyGroup 与 K：支持 G4_K2/G4_K5 以及 T 专项唯一后缀 `__xxx`。 */
export function resolveKernelGroup(groupId: string, kConfig?: 2 | 3 | 5): {
  policyGroup: string;
  kConfig: 2 | 3 | 5;
} {
  // 去掉 `__` 后的实验变体后缀（如 G4_OURS__RR、G4_OURS__N2），取基组名。
  const base = groupId.split('__')[0] ?? groupId;
  // K=2 / K=5 敏感性变体实际都使用本方案 G4_OURS 策略组，只把默认 K 改为 2 / 5（显式传入 kConfig 优先）。
  if (base === 'G4_K2') return { policyGroup: 'G4_OURS', kConfig: kConfig ?? 2 };
  if (base === 'G4_K5') return { policyGroup: 'G4_OURS', kConfig: kConfig ?? 5 };
  // 其余基组直接作为内核 policyGroup，K 默认取 3。
  return { policyGroup: base, kConfig: kConfig ?? 3 };
}

/** 计算内核当前运行指纹（16 位十六进制双 FNV-1a）。 */
export function computeKernelFingerprint(kernel: Kernel): string {
  // 组合内存管理器快照状态与画像库已排序摘要，交给纯函数 computeRunFingerprint 统一哈希。
  return computeRunFingerprint({
    ...kernel.memory.getFingerprintState(),
    profileSummary: kernel.policy.getFingerprintSummary(),
  });
}

export interface PhaseFlipLags {
  phaseFlipLag1Ticks: number;
  phaseFlipLag2Ticks: number;
  phaseFlipLagMeanTicks: number;
}

/** 按 §8.2 L1388 离线规则计算 S6 两次相位翻转滞后（非相位场景由调用方置 -1）。 */
export function computePhaseFlipLags(
  trace: ReadonlyArray<{ tick: number; lifeClass: string }>,
  durationTicks: number,
): PhaseFlipLags {
  // 把稀疏采样轨迹铺平成按下标 tick 直接索引的稠密数组（长度 durationTicks+1，未采样位置填 ''）。
  const byTick: string[] = new Array<string>(durationTicks + 1).fill('');
  for (const sample of trace) {
    // 只收落在 [0, durationTicks] 合法范围内的采样点；同 tick 多条时后写覆盖先写。
    if (sample.tick >= 0 && sample.tick <= durationTicks) byTick[sample.tick] = sample.lifeClass;
  }
  const findLag = (switchTick: number, target: string): number => {
    // 从切换时刻起逐 tick 试探候选稳定起点 t；上限 durationTicks-100 保证 t..t+99 窗口完整落在仿真时长内。
    for (let t = switchTick; t <= durationTicks - 100; t += 1) {
      let matched = true;
      // 内层严格检查连续 100 个采样点的估计寿命档是否全等于目标档（允许切换后经历滑窗排空过渡期）。
      for (let j = 0; j < 100; j += 1) {
        if (byTick[t + j] !== target) {
          matched = false;
          break;
        }
      }
      // 找到首个满足连续 100 tick 窗口的起点即返回滞后时长 t - switchTick。
      if (matched) return t - switchTick;
    }
    // 直到仿真结束都未出现连续 100 tick 目标档窗口，记 -1 表示“未翻转”（不进入正常正值口径）。
    return -1;
  };
  // 第 1 次切换 t=5000 目标 FAST 档；第 2 次切换 t=12000 目标 SLOW 档。
  const l1 = findLag(5000, 'FAST');
  const l2 = findLag(12000, 'SLOW');
  // 均值规则：两次都测得取向下取整平均；仅一次测得取该次；两次都未翻转保持 -1。
  let mean = -1;
  if (l1 >= 0 && l2 >= 0) mean = Math.floor((l1 + l2) / 2);
  else if (l1 >= 0) mean = l1;
  else if (l2 >= 0) mean = l2;
  return { phaseFlipLag1Ticks: l1, phaseFlipLag2Ticks: l2, phaseFlipLagMeanTicks: mean };
}

// 预处理后的运行上下文：就绪的 Kernel 实例、目标推进 tick 数、是否 S6 相位场景、实际生效的 K。
interface PreparedRun {
  kernel: Kernel;
  ticks: number;
  isS6: boolean;
  kConfig: 2 | 3 | 5;
}

function prepareKernel(opts: {
  seed: number;
  scenarioId: string;
  groupId: string;
  kConfig?: 2 | 3 | 5;
  cpuCount?: number;
  schedulerAlgorithm?: 'RR' | 'PRIORITY';
  policySwitches?: Partial<PolicySwitches>;
  backgroundDaemons?: boolean;
  t1Model?: 'KLT' | 'ULT' | 'LWP' | 'FIBER';
  lwpN?: number;
  ticks?: number;
  schedulerFallback?: 'RR' | 'PRIORITY';
  decideAllocationOverride?: KernelOptions['decideAllocationOverride'];
}): PreparedRun {
  // 解析基组与 K（把 G4_K2/G4_K5 映射到 G4_OURS + 对应 K，剥离 __ 变体后缀）。
  const resolved = resolveKernelGroup(opts.groupId, opts.kConfig);
  // 单局 tick 数、CPU 核数默认值；调度算法优先取显式指定值，其次场景回退值（如 T2 变体），最后 RR。
  const ticks = opts.ticks ?? 20000;
  const cpuCount = opts.cpuCount ?? 8;
  const schedulerAlgorithm = opts.schedulerAlgorithm ?? opts.schedulerFallback ?? 'RR';

  // 先不加载默认场景，按专项分支精确装载对应 fixture / plan，避免重复重建状态。
  const kernel = new Kernel({
    rootSeed: opts.seed,
    cpuCount,
    schedulerAlgorithm,
    kConfig: resolved.kConfig,
    policyGroup: resolved.policyGroup,
    // 仅在显式提供时展开可选配置，保持未指定项走内核默认值，避免 undefined 覆盖默认。
    ...(opts.policySwitches !== undefined ? { policySwitches: opts.policySwitches } : {}),
    backgroundDaemons: opts.backgroundDaemons ?? true,
    // 分配裁决覆盖钩子（仅供外层实验桥注入 G5 参考裁决）在提供时透传进内核。
    ...(opts.decideAllocationOverride !== undefined
      ? { decideAllocationOverride: opts.decideAllocationOverride }
      : {}),
  });

  if (opts.scenarioId === 'T1') {
    // T1 专项：按 16 执行流四种承载模型装载专用栈/切换夹具。
    const model = normalizeT1Model(opts.t1Model);
    kernel.loadT1Fixture(model, opts.lwpN);
  } else if (opts.scenarioId === 'T3') {
    // T3 专项：M=16 用户态控制块固定映射到 N 个 LWP 载体，默认 N=2，钳制为 >=1 整数。
    const n = Math.max(1, Math.floor(opts.lwpN ?? 2));
    // 以 S3 混合多线程计划为底座，仅调整 s3_lwp 组的载体数 N，其余线程结构不变。
    const plan = buildScenarioPlan('S3', opts.seed);
    for (const spec of plan.initialThreads) {
      if (spec.kind === 'LWP' && spec.lwpGroupTag === 's3_lwp') spec.count = n;
      if (spec.kind === 'LWP_UCB' && spec.carrierGroupTag === 's3_lwp') spec.lwpCount = n;
    }
    kernel.loadScenarioPlan(plan);
  } else {
    // T2 复用 S3 混合负载计划（区别仅在调度算法 RR vs PRIORITY）；其余必须是正式场景 ID。
    const targetScenario = opts.scenarioId === 'T2' ? 'S3' : opts.scenarioId;
    if (!isScenarioId(targetScenario)) {
      throw new Error(`runBatch/runExperimentJob 不支持的场景 "${opts.scenarioId}"`);
    }
    kernel.loadScenario(targetScenario, opts.seed);
  }

  return { kernel, ticks, isS6: opts.scenarioId === 'S6', kConfig: kernel.getConfig().kConfig };
}

function advanceAndCollect(kernel: Kernel, ticks: number, sampleS6: boolean): Array<{
  tick: number;
  lifeClass: string;
  behaviorTag: string;
}> {
  const trace: Array<{ tick: number; lifeClass: string; behaviorTag: string }> = [];
  // 逐 tick 步进：保证每个 tick 结束时刻都能精确采样到寿命档，不漏掉短暂相位。
  for (let t = 0; t < ticks; t += 1) {
    kernel.step(1);
    if (sampleS6) {
      // 查询 S6 业务站点（非共享、非内核块）当前策略给出的寿命估计，只写入离线轨迹供事后算翻转滞后。
      const est = kernel.policy.getEstimateForContext(SITE_S6_BIZ, false, false, kernel.tick);
      trace.push({ tick: kernel.tick, lifeClass: est.lifeClass, behaviorTag: est.behaviorTag });
    }
  }
  return trace;
}

function finishMetrics(kernel: Kernel, isS6: boolean, trace: ReadonlyArray<{ tick: number; lifeClass: string }>, ticks: number): MetricsSnapshot {
  // 先取内核原生期末指标快照，再对 S6 场景用离线轨迹覆盖三个相位翻转滞后字段。
  const metrics = kernel.getMetricsSnapshot();
  if (isS6) {
    const lags = computePhaseFlipLags(trace, ticks);
    metrics.phaseFlipLag1Ticks = lags.phaseFlipLag1Ticks;
    metrics.phaseFlipLag2Ticks = lags.phaseFlipLag2Ticks;
    metrics.phaseFlipLagMeanTicks = lags.phaseFlipLagMeanTicks;
  }
  return metrics;
}

// 函数重载声明（仅类型层，运行期只有下面一个实现）：兼容旧三参 (seed, ticks, options) 与新单对象 options。
export function runBatch(seed: number, ticks?: number, legacyOptions?: LegacyBatchOptions): BatchResult;
export function runBatch(options: RunBatchOptions): BatchResult;
export function runBatch(
  arg1: number | RunBatchOptions,
  arg2?: number,
  arg3?: LegacyBatchOptions,
): BatchResult {
  // 把数字首参的旧调用形式归一化为 RunBatchOptions 对象，后续流程只处理统一结构。
  const opts: RunBatchOptions = typeof arg1 === 'number'
    ? { seed: arg1, ticks: arg2, ...(arg3 ?? {}) }
    : arg1;

  // 场景默认规则：显式 scenarioId 优先；未传但指定了 t1Model 时按 T1 处理；否则默认 S1。
  const scenarioId = opts.scenarioId ?? (opts.t1Model ? 'T1' : 'S1');
  const rawScenario: string = scenarioId;
  const ticks = opts.ticks ?? 20000;
  const groupId = opts.groupId ?? 'G4_OURS';

  const prepared = prepareKernel({
    seed: opts.seed,
    // 只要场景为 T1 或显式给了 t1Model 就强制走 T1 夹具分支。
    scenarioId: rawScenario === 'T1' || opts.t1Model ? 'T1' : rawScenario,
    groupId,
    kConfig: opts.kConfig,
    cpuCount: opts.cpuCount ?? 8,
    schedulerAlgorithm: opts.schedulerAlgorithm ?? 'RR',
    policySwitches: opts.policySwitches,
    backgroundDaemons: opts.backgroundDaemons ?? true,
    t1Model: opts.t1Model ?? (rawScenario === 'T1' ? 'KLT' : undefined),
    lwpN: opts.lwpN,
    ticks,
    decideAllocationOverride: opts.decideAllocationOverride,
  });

  // 推进仿真并按需采集 S6 轨迹，随后收尾计算指标与 16 位运行指纹。
  const trace = advanceAndCollect(prepared.kernel, ticks, prepared.isS6);
  const metrics = finishMetrics(prepared.kernel, prepared.isS6, trace, ticks);
  const fingerprint = computeKernelFingerprint(prepared.kernel);
  // 单局仅在结束时跑一次 deep 不变量自检（§13.2）。
  const invariantErrors = prepared.kernel.verify();
  const result: BatchResult = {
    seed: opts.seed,
    ticks,
    // fingerprint 与 run_fingerprint 同值双写，兼容桌面自检字段与 CSV 字段命名。
    fingerprint,
    run_fingerprint: fingerprint,
    metrics,
    invariantErrors,
  };
  // S6 默认附带相位轨迹；非 S6 仅在调用方显式要求 samplePhaseTrace 时附带。
  if (prepared.isS6 || opts.samplePhaseTrace) result.phaseTrace = trace;
  return result;
}

/**
 * 执行一条矩阵实验任务并返回完全扁平的 ExperimentRow（标识列 + 41 项指标）。
 * G5 的 decideAllocationOverride 由 tools/ 工作线程构造后通过第二参传入。
 */
export function runExperimentJob(
  job: ExperimentJobInput,
  decideAllocationOverride?: KernelOptions['decideAllocationOverride'],
): ExperimentRow {
  const scenarioCol = job.scenarioId;
  const ticks = job.ticks ?? 20000;
  const groupId = job.groupId;
  const prepared = prepareKernel({
    seed: job.seed,
    scenarioId: scenarioCol,
    groupId,
    kConfig: job.kConfig,
    cpuCount: job.cpuCount ?? 8,
    schedulerAlgorithm: job.schedulerAlgorithm,
    // T2 若未显式传 schedulerAlgorithm，则从 variantTag（PRIORITY / RR）推导调度回退值；非 T2 固定回退 RR。
    schedulerFallback: scenarioCol === 'T2'
      ? (job.variantTag === 'PRIORITY' ? 'PRIORITY' : 'RR')
      : 'RR',
    ticks,
    // T3 静态 LWP 载体数 N：优先 lwpN，否则按 variantTag === 'N=4' 判 4，其余默认 2。
    lwpN: scenarioCol === 'T3'
      ? (job.lwpN ?? (job.variantTag === 'N=4' ? 4 : 2))
      : job.lwpN,
    // T1 承载模型：优先 t1Model，否则把 variantTag（如 KLT/ULT/LWP/FIBER）规范化后作为模型名。
    t1Model: scenarioCol === 'T1'
      ? (job.t1Model ?? normalizeT1Model(job.variantTag ?? 'KLT'))
      : job.t1Model,
    decideAllocationOverride,
  });

  // 推进仿真、收尾指标并计算 16 位指纹，同时读取内核最终生效的配置用于回填行标识。
  const trace = advanceAndCollect(prepared.kernel, ticks, prepared.isS6);
  const metrics = finishMetrics(prepared.kernel, prepared.isS6, trace, ticks);
  const fingerprint = computeKernelFingerprint(prepared.kernel);
  const cfg = prepared.kernel.getConfig();

  // variantTag 兜底：计划未填非空标签时，T1 填模型名、T2 填实际调度算法名、T3 填 N=<lwpN>，保证排序键可区分变体。
  let variantTag = job.variantTag ?? '';
  if (!variantTag) {
    if (scenarioCol === 'T1') variantTag = normalizeT1Model(job.t1Model ?? 'KLT');
    else if (scenarioCol === 'T2') variantTag = cfg.schedulerAlgorithm;
    else if (scenarioCol === 'T3') variantTag = `N=${job.lwpN ?? 2}`;
  }

  // 先铺开全部指标字段，再写标识列与指纹；durationTicks 覆写为内核实际 tick 计数值。
  return {
    ...metrics,
    groupId,
    scenarioId: scenarioCol,
    seed: job.seed,
    variantTag,
    kConfig: prepared.kConfig,
    schedulerAlgorithm: cfg.schedulerAlgorithm,
    run_fingerprint: fingerprint,
    durationTicks: prepared.kernel.tick,
  };
}
