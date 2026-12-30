/**
 * 视图一“自定义添加线程”纯逻辑辅助模块（设计 §5.1 / §5.2，与内核解耦仅调用 Kernel 公开派生 API）。
 *
 * 职责：
 * 1. 定义可添加的 5 类执行流模型（KLT / ULT / LWP / FIBER / KTHREAD）与安全脚本模板清单；
 * 2. 计算不同模型与数量的物理栈片开销预估（KLT/LWP=6片、KTHREAD=4片、ULT=2片、FIBER=0片）；
 * 3. 批量调用 Kernel.createProcess / createKlt / spawnLwp / spawnUcb / spawnKthread 执行创建并返回统计结果。
 */
import type { Kernel } from '../../../01_组长_架构与内核/src/core/kernel';
import type { ScenarioId } from '../world/scenario_types';

// 允许用户在左侧进程树中自定义添加的线程模型。
export type CustomThreadModel = 'KLT' | 'ULT' | 'LWP' | 'FIBER' | 'KTHREAD';

export interface CustomScriptOption {
  func: string;
  label: string;
}

// 供下拉框展示的合法脚本模板（全部来自 templates.ts 已注册模板）。
export const CUSTOM_SCRIPT_OPTIONS: readonly CustomScriptOption[] = [
  { func: 'wl_io_heavy', label: 'IO_HEAVY · 磁盘读写密集型（wl_io_heavy）' },
  { func: 'wl_net_session', label: 'NET_SESSION · 网络长连接型（wl_net_session）' },
  { func: 'wl_cpu_heavy', label: 'CPU_HEAVY · 大对象计算型（wl_cpu_heavy）' },
  { func: 'wl_interactive', label: 'INTERACTIVE · 交互短周期型（wl_interactive）' },
  { func: 'wl_batch', label: 'BATCH · 批处理成组申请（wl_batch）' },
  { func: 'wl_daemon', label: 'DAEMON · 常驻配置守护型（wl_daemon）' },
  { func: 'wl_realtime', label: 'REALTIME · 实时周期任务（wl_realtime）' },
  { func: 't1_work', label: 'T1_WORK · 轻量混合 I/O（t1_work）' },
  { func: 's3_ult_worker', label: 'S3_ULT · 锁互斥计算流（s3_ult_worker）' },
  { func: 's3_fiber_packet', label: 'S3_FIBER · 非阻塞收包流（s3_fiber_packet）' },
];

export interface CustomThreadSpawnRequest {
  // 目标 PID；传 'new_process' 时先创建一个独立宿主进程再把线程挂入该进程。
  target: number | 'new_process';
  programName?: string;
  model: CustomThreadModel;
  count: number;
  scriptFunc: string;
  // 仅 ULT / FIBER 使用：显式指定绑定的载体 KSE 编号（省略或失效时自动回退目标进程首个存活 KSE）。
  carrierKseId?: number;
}

export interface CustomThreadSpawnResult {
  targetPid: number;
  createdNewProcess: boolean;
  model: CustomThreadModel;
  requestedCount: number;
  createdCount: number;
  queuedCount: number;
  createdIds: number[];
  error?: string;
}

// 估算添加指定数量线程所需的物理栈片数（仅用于界面实时提示，不参与内核真实分配）。
export function estimateStackFrames(
  model: CustomThreadModel,
  count: number,
  creatingNewProcess: boolean,
): number {
  const safeCount = Math.max(1, Math.min(64, Math.floor(count)));
  const perThread = model === 'KLT' || model === 'LWP'
    ? 6
    : model === 'KTHREAD'
      ? 4
      : model === 'ULT'
        ? 2
        : 0;
  // 新建宿主进程时：ULT/FIBER 用 pureCarrier 主 KSE（4 片内核栈），其余需 4+2=6 片。
  const procBase = creatingNewProcess ? (model === 'ULT' || model === 'FIBER' ? 4 : 6) : 0;
  return procBase + perThread * safeCount;
}

// 批量向指定进程（或新建宿主进程）添加自定义数量与类型的线程。
export function spawnCustomThreads(kernel: Kernel, req: CustomThreadSpawnRequest): CustomThreadSpawnResult {
  const safeCount = Math.max(1, Math.min(64, Math.floor(Number.isFinite(req.count) ? req.count : 1)));
  const scriptFunc = req.scriptFunc.trim() || 'wl_io_heavy';
  const snapBefore = kernel.snapshot();

  let targetPid: number;
  let createdNewProcess = false;

  if (req.target === 'new_process') {
    // 挑选 7001 起尚未占用的 PID，避免与常规场景（101..1100）和守护进程（900001+）冲突。
    let nextPid = 7001;
    const used = new Set(snapBefore.processes.map((p) => p.pid));
    while (used.has(nextPid)) nextPid += 1;
    const cleanName = (req.programName ?? '').trim() || `CustomApp_${nextPid}`;
    const isKernel = req.model === 'KTHREAD';
    kernel.createProcess(cleanName, nextPid, 5, {
      mainScriptFunc: 'host_idle_loop',
      pureCarrier: req.model === 'ULT' || req.model === 'FIBER',
      isKernelProcess: isKernel,
      role: isKernel ? 'KERNEL_DAEMON' : 'APP',
      threadLibKind: req.model,
    });
    targetPid = nextPid;
    createdNewProcess = true;
  } else {
    const proc = snapBefore.processes.find((p) => p.pid === req.target && p.state !== 'TERMINATED');
    if (!proc) {
      return {
        targetPid: req.target,
        createdNewProcess: false,
        model: req.model,
        requestedCount: safeCount,
        createdCount: 0,
        queuedCount: 0,
        createdIds: [],
        error: `目标进程 PID ${req.target} 不存在或已退出`,
      };
    }
    targetPid = proc.pid;
  }

  let carrierKseId = req.carrierKseId;
  if (req.model === 'ULT' || req.model === 'FIBER') {
    const snapNow = kernel.snapshot();
    const aliveKses = snapNow.kses.filter((k) => k.pid === targetPid && k.state !== 'TERMINATED');
    const matched = carrierKseId !== undefined ? aliveKses.find((k) => k.kseId === carrierKseId) : undefined;
    const preferred = matched
      ?? aliveKses.find((k) => k.model === 'LWP' || k.model === 'PROCESS_MAIN')
      ?? aliveKses[0];
    if (!preferred) {
      return {
        targetPid,
        createdNewProcess,
        model: req.model,
        requestedCount: safeCount,
        createdCount: 0,
        queuedCount: 0,
        createdIds: [],
        error: `PID ${targetPid} 当前没有可用的存活载体 KSE（请先添加 KLT/LWP 或新建进程）`,
      };
    }
    carrierKseId = preferred.kseId;
  }

  let createdCount = 0;
  let queuedCount = 0;
  const createdIds: number[] = [];

  for (let i = 0; i < safeCount; i += 1) {
    let id = -1;
    if (req.model === 'KLT') {
      id = kernel.createKlt(targetPid, scriptFunc);
    } else if (req.model === 'LWP') {
      id = kernel.spawnLwp(targetPid, scriptFunc);
    } else if (req.model === 'KTHREAD') {
      id = kernel.spawnKthread(scriptFunc, targetPid);
    } else {
      id = kernel.spawnUcb(targetPid, carrierKseId!, req.model, scriptFunc);
    }
    if (id >= 0) {
      createdCount += 1;
      createdIds.push(id);
    } else {
      queuedCount += 1;
    }
  }

  return {
    targetPid,
    createdNewProcess,
    model: req.model,
    requestedCount: safeCount,
    createdCount,
    queuedCount,
    createdIds,
  };
}

interface ScenarioSpawnBatch {
  // existing_first: 挂入首个存活用户进程；existing_each: 向每个已有场景宿主各自补充；new_process: 新建独立宿主进程。
  target: 'existing_first' | 'existing_each' | 'new_process';
  programName?: string;
  model: CustomThreadModel;
  scriptFunc: string;
  count: number;
}

interface ScenarioPresetSpawnSpec {
  // 是否在工作台切换/装载该场景的 tick=0 阶段自动补齐初始线程（仅针对默认初始为空载宿主的场景）。
  seedOnLoad: boolean;
  summary: string;
  batches: readonly ScenarioSpawnBatch[];
}

const SCENARIO_PRESET_SPAWNS: Record<ScenarioId, ScenarioPresetSpawnSpec> = {
  S1: {
    seedOnLoad: false,
    summary: '新建 1 个混合型用户进程（2 个 KLT 磁盘流 + 2 个 ULT 交互流）',
    batches: [
      { target: 'new_process', programName: 'S1_Custom_Mixed', model: 'KLT', scriptFunc: 'wl_io_heavy', count: 2 },
      { target: 'existing_first', model: 'ULT', scriptFunc: 'wl_interactive', count: 2 },
    ],
  },
  S2: {
    seedOnLoad: true,
    summary: '在 S2 双宿主进程中各补充 1 个慢寿命 + 3 个快寿命 KLT（严格 1:3 交错）',
    batches: [
      { target: 'existing_each', model: 'KLT', scriptFunc: 'wl_batch', count: 1 },
      { target: 'existing_each', model: 'KLT', scriptFunc: 'wl_cpu_heavy', count: 3 },
    ],
  },
  S3: {
    seedOnLoad: false,
    summary: '新建 1 个多线程拓扑进程（2 个 KLT + 2 个 ULT + 2 个 FIBER）',
    batches: [
      { target: 'new_process', programName: 'S3_Custom_Topo', model: 'KLT', scriptFunc: 'wl_cpu_heavy', count: 2 },
      { target: 'existing_first', model: 'ULT', scriptFunc: 'wl_interactive', count: 2 },
      { target: 'existing_first', model: 'FIBER', scriptFunc: 's3_fiber_packet', count: 2 },
    ],
  },
  S4: {
    seedOnLoad: true,
    summary: '新建冷启动实验进程并挂载批处理与磁盘 I/O KLT（4 个工作线程）',
    batches: [
      { target: 'new_process', programName: 'S4_ColdStart_Worker', model: 'KLT', scriptFunc: 'wl_batch', count: 2 },
      { target: 'existing_first', model: 'KLT', scriptFunc: 'wl_io_heavy', count: 2 },
    ],
  },
  S5: {
    seedOnLoad: true,
    summary: '在 S5 四个稳态服务进程中各补充 2 个混合 I/O 与计算 KLT（共 8 个工作线程）',
    batches: [
      { target: 'existing_each', model: 'KLT', scriptFunc: 'wl_io_heavy', count: 1 },
      { target: 'existing_each', model: 'KLT', scriptFunc: 'wl_cpu_heavy', count: 1 },
    ],
  },
  S6: {
    seedOnLoad: true,
    summary: '新建相位切换工作进程并挂载交互型与批处理 KLT（4 个工作线程）',
    batches: [
      { target: 'new_process', programName: 'S6_Phase_Worker', model: 'KLT', scriptFunc: 'wl_interactive', count: 2 },
      { target: 'existing_first', model: 'KLT', scriptFunc: 'wl_batch', count: 2 },
    ],
  },
  'H-S1': {
    seedOnLoad: true,
    summary: '在 H-S1 双宿主中各补充 3 个不同寿命/尺寸特征 KLT（共 6 个工作线程）',
    batches: [
      { target: 'existing_each', model: 'KLT', scriptFunc: 'wl_cpu_heavy', count: 1 },
      { target: 'existing_each', model: 'KLT', scriptFunc: 'wl_io_heavy', count: 1 },
      { target: 'existing_each', model: 'KLT', scriptFunc: 'wl_batch', count: 1 },
    ],
  },
  'H-S2': {
    seedOnLoad: true,
    summary: '在 H-S2 四宿主中各补充 1 个磁盘 + 1 个网络 I/O KLT（共 8 个工作线程）',
    batches: [
      { target: 'existing_each', model: 'KLT', scriptFunc: 'wl_io_heavy', count: 1 },
      { target: 'existing_each', model: 'KLT', scriptFunc: 'wl_net_session', count: 1 },
    ],
  },
  CUSTOM: {
    seedOnLoad: false,
    summary: '新建 1 个自定义混合负载用户进程（2 个 KLT + 2 个 ULT）',
    batches: [
      { target: 'new_process', programName: 'Custom_Mixed_App', model: 'KLT', scriptFunc: 'wl_io_heavy', count: 2 },
      { target: 'existing_first', model: 'ULT', scriptFunc: 'wl_interactive', count: 2 },
    ],
  },
};

export interface ScenarioSpawnSummaryResult {
  addedProcesses: number;
  addedThreads: number;
  queuedThreads: number;
}

// 获取当前场景对应的自动补齐方案说明文案（供弹窗提示展示）。
export function getScenarioPresetSummary(scenarioId: ScenarioId): string {
  return (SCENARIO_PRESET_SPAWNS[scenarioId] ?? SCENARIO_PRESET_SPAWNS.S1).summary;
}

// 按所选场景自动添加匹配的进程与线程：
// - mode='initial' 仅在场景默认 tick=0 为空载宿主时自动补齐，让左侧树一打开即呈现完整进程/线程结构；
// - mode='manual' 无论何种场景都按当前场景特征追加一批匹配的进程与线程。
export function spawnScenarioMatchedThreads(
  kernel: Kernel,
  scenarioId: ScenarioId,
  mode: 'initial' | 'manual',
): ScenarioSpawnSummaryResult {
  const spec = SCENARIO_PRESET_SPAWNS[scenarioId] ?? SCENARIO_PRESET_SPAWNS.S1;
  if (mode === 'initial' && !spec.seedOnLoad) {
    return { addedProcesses: 0, addedThreads: 0, queuedThreads: 0 };
  }

  let addedProcesses = 0;
  let addedThreads = 0;
  let queuedThreads = 0;
  let lastCreatedPid: number | undefined;

  for (const batch of spec.batches) {
    const snap = kernel.snapshot();
    const userProcs = snap.processes.filter((p) => !p.isKernelProcess && p.state !== 'TERMINATED');
    if (batch.target === 'new_process') {
      const res = spawnCustomThreads(kernel, {
        target: 'new_process',
        programName: batch.programName,
        model: batch.model,
        scriptFunc: batch.scriptFunc,
        count: batch.count,
      });
      if (res.createdNewProcess) {
        addedProcesses += 1;
        lastCreatedPid = res.targetPid;
      }
      addedThreads += res.createdCount;
      queuedThreads += res.queuedCount;
    } else if (batch.target === 'existing_each') {
      const targets = userProcs.length > 0 ? userProcs : [];
      if (targets.length === 0) {
        const res = spawnCustomThreads(kernel, {
          target: 'new_process',
          programName: `${scenarioId}_Host`,
          model: batch.model,
          scriptFunc: batch.scriptFunc,
          count: batch.count,
        });
        if (res.createdNewProcess) addedProcesses += 1;
        addedThreads += res.createdCount;
        queuedThreads += res.queuedCount;
      } else {
        for (const p of targets) {
          const res = spawnCustomThreads(kernel, {
            target: p.pid,
            model: batch.model,
            scriptFunc: batch.scriptFunc,
            count: batch.count,
          });
          addedThreads += res.createdCount;
          queuedThreads += res.queuedCount;
        }
      }
    } else {
      const targetPid = lastCreatedPid ?? userProcs[0]?.pid;
      const res = spawnCustomThreads(kernel, {
        target: targetPid ?? 'new_process',
        programName: `${scenarioId}_Worker`,
        model: batch.model,
        scriptFunc: batch.scriptFunc,
        count: batch.count,
      });
      if (res.createdNewProcess) {
        addedProcesses += 1;
        lastCreatedPid = res.targetPid;
      }
      addedThreads += res.createdCount;
      queuedThreads += res.queuedCount;
    }
  }

  return { addedProcesses, addedThreads, queuedThreads };
}
