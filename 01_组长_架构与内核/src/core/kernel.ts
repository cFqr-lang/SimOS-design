/**
 * SimOS 内核总装与调度主循环（设计 v2.5.5 §3、§7.4.1、§9.4）。
 *
 * 职责边界：
 *  - K 负责 KSE/UCB 生命周期、两级调度、内核债务总账、同步原语恢复配合、虚拟设备/DMA 唤醒、
 *    世界层固定计划桥与自然释放定时器、Monitor 事件单总线；
 *  - M 负责全部物理片/页表/Slab/分区池/整理/映射与业务块分配释放；
 *  - P 负责 PolicyEngine（Monitor/画像/策略/寿命学习）与微指令解释器；
 *  - 所有跨模块内存事件只经 emitKernelEvent 单次喂 policy.onKernelEvent 并推入 UI 环形事件队列。
 */
import type {
  AllocDecision, AllocOutcome, BlockReason, CompactReport, ExecContext, ExecHost,
  KernelAllocRequest, KernelOptions, KSE, MemoryDeps, MetricsSnapshot, MicroInstr, MonitorEvent, PCB,
  PendingOp, PolicySwitches, ProcessRole, SyscallInstr, SyscallStepStatus, ThreadModel, UCB, WorkloadKind, ZoneId,
} from './types';
import type { ExecutionStep } from '../../../04_成员_设备世界与可视化/src/world/interpreter';
import { MemoryManager } from '../../../03_成员_内存管理与寿命策略/src/core/memory';
import { PolicyEngine, getPolicyPreset } from '../../../03_成员_内存管理与寿命策略/src/core/policy';
import { ProcessTable } from '../../../02_成员_进程线程与调度/src/core/process';
import { ThreadTable } from '../../../02_成员_进程线程与调度/src/core/threads';
import { Scheduler, type SchedulerAlgorithm } from '../../../02_成员_进程线程与调度/src/core/scheduler';
import { UltDispatcher } from '../../../02_成员_进程线程与调度/src/core/ult_dispatch';
import { SyncIpc } from '../../../02_成员_进程线程与调度/src/core/sync_ipc';
import { VirtualDevices } from '../../../04_成员_设备世界与可视化/src/core/devices';
import { executeInstruction, resumeBlockedCall, buildAllocSiteId, type SyscallContext } from '../../../04_成员_设备世界与可视化/src/core/syscall';
import { NaturalFreeTable } from '../../../04_成员_设备世界与可视化/src/core/runtime/natural_free';
import { PendingSpawnQueue } from '../../../04_成员_设备世界与可视化/src/core/runtime/spawn_queue';
import { WorldBridgeState, type WorldAllocTask } from '../../../04_成员_设备世界与可视化/src/core/runtime/world_bridge';
import { Interpreter, loadFunction } from '../../../04_成员_设备世界与可视化/src/world/interpreter';
import { buildScenarioPlan, buildT1Plan } from '../../../04_成员_设备世界与可视化/src/world/scenarios';
import { getAllTemplates, SITE_S6_BIZ } from '../../../04_成员_设备世界与可视化/src/world/templates';
import type {
  InitialProcessSpec, InitialThreadSpec, PlannedBatch, ScenarioId, ScenarioPlan, SpawnPlanItem,
  WorldChannelSpec,
} from '../../../04_成员_设备世界与可视化/src/world/scenario_types';

export interface KernelInitOptions extends KernelOptions {
  rootSeed?: number;
  cpuCount?: number;
  quantumTicks?: number;
  totalFrames?: number;
  schedulerAlgorithm?: 'RR' | 'PRIORITY';
  kConfig?: 2 | 3 | 5;
  policyGroup?: string;
  policySwitches?: Partial<PolicySwitches>;
  scenarioId?: ScenarioId;
  samplePhaseTrace?: boolean;
}

export type DemoKernelOptions = KernelInitOptions;

interface Execution {
  carrier: KSE;
  ucb?: UCB;
}

interface StackAttachRetry {
  kseId: number;
  needKernel: boolean;
  needUser: boolean;
  nextRetryTick: number;
}

interface DecisionLogRow {
  tick: number;
  pid: number;
  zoneId: string;
  reasonCode: string;
  reasonText: string;
}

// 内核守护进程专用高位 pid（900001/900002），远离普通用户 pid；对应的 arrivalSeq 取 99_000_001/2 防止与业务任务逻辑序号碰撞。
const KFLUSH_PID = 900001;
const KRECLAIM_PID = 900002;
const DAEMON_ARRIVAL_FLUSH = 99_000_001;
const DAEMON_ARRIVAL_RECLAIM = 99_000_002;

// kConfig 指定分区配置档位（2/3/5）；显式传合法值优先，否则按策略组 G4_K2→2、G4_K5→5 推断，其余默认 3。
function normalizeKConfig(groupId: string, kConfig?: 2 | 3 | 5): 2 | 3 | 5 {
  if (kConfig === 2 || kConfig === 3 || kConfig === 5) return kConfig;
  if (groupId === 'G4_K2') return 2;
  if (groupId === 'G4_K5') return 5;
  return 3;
}

export class Kernel {
  // 内核总装的八大核心子模块句柄：M 内存管理、P 策略引擎、PCB 表、KSE/UCB 线程表、第一级调度器、同步 IPC、虚拟设备、第二级 UCB 调度器，统一在 rebuildKernelState 重建。
  memory!: MemoryManager;
  policy!: PolicyEngine;
  processes!: ProcessTable;
  threads!: ThreadTable;
  scheduler!: Scheduler;
  sync!: SyncIpc;
  devices!: VirtualDevices;
  dispatcher!: UltDispatcher;

  // 全局逻辑时钟 currentTick 只在 stepOneTick 开头递增，所有超时唤醒、到期桶、延迟模拟与窗口统计都以它为唯一时间基准（不用系统墙钟）。
  private currentTick = 0;
  private cfg: {
    rootSeed: number;
    cpuCount: number;
    quantumTicks: number;
    totalFrames: number;
    schedulerAlgorithm: SchedulerAlgorithm;
    kConfig: 2 | 3 | 5;
    policyGroup: string;
    policySwitches?: Partial<PolicySwitches>;
    scenarioId?: ScenarioId;
    backgroundDaemons: boolean;
    samplePhaseTrace: boolean;
  };

  // scripts 保存编译后的可执行函数（loadFunction 产物）；userScripts 保存用户手工装载的原始微指令，供内核状态重建后恢复脚本表。
  private scripts = new Map<string, ReturnType<typeof loadFunction>>();
  private userScripts = new Map<string, MicroInstr[]>();
  private interpreter!: Interpreter;

  // 运行期三张辅助结构：世界自然释放桶、外部派生重试队列（周期 20 tick）、世界固定计划索引桥，随每次内核状态重建重新实例化。
  private naturalFree = new NaturalFreeTable();
  private spawnQueue = new PendingSpawnQueue(20);
  private world = new WorldBridgeState();
  private currentScenarioPlan: ScenarioPlan | null = null;

  // 主 KSE 栈补挂重试队列（建进程时栈不足不失败，延后补挂）；pidArrivalSeq 固定每个进程首达序号；childOrdinalByArrival 为同批次派生子流分配递增 spawnOrdinal。
  private stackAttachQueue: StackAttachRetry[] = [];
  private pidArrivalSeq = new Map<number, number>();
  private childOrdinalByArrival = new Map<number, number>();
  // 在线动态派生请求的 arrivalSeq 从 50,000,000 起递增，与预生成计划的小序号段隔离，避免逻辑任务序号冲突。
  private nextOnlineArrivalSeq = 50_000_000;

  // dmaStagingByCarrier 缓存各宿主 KSE 的业务 DMA 暂存块；finalizedProcesses 保证进程退出清算只做一次；yieldedKseIds 记录发生过用户主动让出的 KSE。
  private dmaStagingByCarrier = new Map<number, number>();
  private finalizedProcesses = new Set<number>();
  private yieldedKseIds = new Set<number>();

  // 指标与债务总账
  // 内核债务总账 kernelGlobalDebtTotal 与各 KSE 的 kernelDebtTicks 分开记账：前者汇总全局内核债务口径供指标输出，后者决定单 KSE 上核后需先偿还多少 tick 才能跑用户代码。
  private kernelGlobalDebtTotal = 0;
  private mallocMacroTotal = 0;
  private mallocMacroSuccess = 0;
  // 核心指标计数器：完成执行流数、中断次数、宿主内核阻塞导致的连带停滞 tick 数、实时截止期违约次数、派生栈饥饿重试 tick 数。
  private completedTaskCount = 0;
  private interruptCount = 0;
  private carrierBlockCascadeTicks = 0;
  private deadlineMissCount = 0;
  private spawnStarveRetryTicks = 0;
  private allocEventCount = 0;
  private freeEventCount = 0;

  // UI 事件环形缓冲（上限 500 条）与分配决策日志（上限 200 条）只服务于观测展示，绝不回灌调度或内存策略。
  private readonly uiEvents: MonitorEvent[] = [];
  private readonly decisionLog: DecisionLogRow[] = [];
  // bridgeCallKey 在世界层逻辑分配桥执行期间暂存计划给定的逻辑任务身份，供 M 查询分配序号时使用；activeSyscallCtx 与 activeExec 记录当前微步的执行上下文供嵌套回调反查。
  private bridgeCallKey: { logicalTaskOrdinal: number; siteCallOrdinalInTask: number; refTick: number } | null = null;
  private activeSyscallCtx: ExecContext | null = null;
  private activeExec: Execution | null = null;

  // 后台守护与窗口统计
  // 记录 kflushd 与 kreclaimd 的 KSE 编号以及待执行的整理建议：策略周期产生的整理建议先暂存，等 kreclaimd 真正拿到 CPU 预算时才执行。
  private flushDaemonKseId: number | null = null;
  private reclaimDaemonKseId: number | null = null;
  private pendingCompactAdvice: { targetZone: ZoneId | 'ALL'; maxReclaimPages: number } | null = null;

  // 20 tick 窗口累加器（CPU、磁盘阻塞、网络阻塞增量）与最近若干 tick 的忙核槽位历史，分别用于 SCHED_STAT 事件与 CPU 利用率千分比估计。
  private winCpuByPid = new Map<number, number>();
  private winDiskByPid = new Map<number, number>();
  private winNetByPid = new Map<number, number>();
  private readonly busyTicksHistory: number[] = [];
  private readonly deadlineWindows = new Map<number, { startTick: number; cpuIn80: number; missed: boolean }>();

  // 在线人工扰动滑块千分比（1000 为基准 1.0）：只有二者偏离 1000 时才额外注入在线激励，默认不干扰预生成的固定场景计划。
  private arrivalRatePermille = 1000;
  private lifeRatioPermille = 1000;
  private lastOnlineInjectTick = 0;
  private onlineBurstIndex = 0;

  private phaseTrace: Array<{ tick: number; lifeClass: string; behaviorTag: string }> = [];
  private readonly worldFirstAttemptTicks = new Map<string, number>();
  private readonly worldAllocTrace: Array<{
    batchEmitTick: number; itemKey: string; attemptTick: number; ok: boolean; attemptIndex: number;
  }> = [];

  private readonly execHost: ExecHost;

  constructor(options: KernelInitOptions = {}) {
    // 先创建解释器宿主桥（其闭包绑定 this，内核子系统重建后依然访问最新对象），再归一化配置并初始化全部内核状态；指定了场景则立即装载。
    this.execHost = this.createExecHost();
    this.cfg = this.normalizeConfig(options);
    this.rebuildKernelState();
    if (this.cfg.scenarioId !== undefined) {
      this.loadScenario(this.cfg.scenarioId, this.cfg.rootSeed);
    }
  }

  // 对外只读时钟与内核债务总账访问器，避免外部直接改写内部字段破坏状态机一致性。
  get tick(): number {
    return this.currentTick;
  }

  get kernelDebtTicksTotal(): number {
    return this.kernelGlobalDebtTotal;
  }

  // ---------------------------------------------------------------------------
  // 配置与状态重建
  // ---------------------------------------------------------------------------

  private normalizeConfig(options: KernelInitOptions): Kernel['cfg'] {
    // 默认策略组 G4_OURS；核数、时间片、物理帧数向下取整并保证至少为 1；策略开关覆盖与场景号仅在显式传入时写入，防止 undefined 抹掉默认配置。
    const policyGroup = options.policyGroup ?? 'G4_OURS';
    const kConfig = normalizeKConfig(policyGroup, options.kConfig);
    const cfg: Kernel['cfg'] = {
      rootSeed: options.rootSeed ?? 42,
      cpuCount: Math.max(1, Math.floor(options.cpuCount ?? 4)),
      quantumTicks: Math.max(1, Math.floor(options.quantumTicks ?? 20)),
      totalFrames: Math.max(1, Math.floor(options.totalFrames ?? 4096)),
      schedulerAlgorithm: options.schedulerAlgorithm ?? 'RR',
      kConfig,
      policyGroup,
      backgroundDaemons: options.backgroundDaemons ?? true,
      samplePhaseTrace: options.samplePhaseTrace ?? false,
    };
    if (options.policySwitches !== undefined) cfg.policySwitches = { ...options.policySwitches };
    if (options.scenarioId !== undefined) cfg.scenarioId = options.scenarioId;
    if (options.decideAllocationOverride !== undefined) this.decideAllocationOverrideOpt = options.decideAllocationOverride;
    return cfg;
  }

  private decideAllocationOverrideOpt?: KernelOptions['decideAllocationOverride'];

  private rebuildKernelState(): void {
    // 清零全部运行态计数、事件缓冲、重试队列、窗口统计与守护状态（userScripts 刻意保留，以便重建后把用户脚本重新挂回 scripts）。
    this.currentTick = 0;
    this.kernelGlobalDebtTotal = 0;
    this.mallocMacroTotal = 0;
    this.mallocMacroSuccess = 0;
    this.completedTaskCount = 0;
    this.interruptCount = 0;
    this.carrierBlockCascadeTicks = 0;
    this.deadlineMissCount = 0;
    this.spawnStarveRetryTicks = 0;
    this.allocEventCount = 0;
    this.freeEventCount = 0;
    this.uiEvents.length = 0;
    this.decisionLog.length = 0;
    this.bridgeCallKey = null;
    this.activeSyscallCtx = null;
    this.activeExec = null;
    this.phaseTrace = [];
    this.worldFirstAttemptTicks.clear();
    this.worldAllocTrace.length = 0;

    this.stackAttachQueue = [];
    this.pidArrivalSeq = new Map();
    this.childOrdinalByArrival = new Map();
    this.nextOnlineArrivalSeq = 50_000_000;
    this.dmaStagingByCarrier = new Map();
    this.finalizedProcesses = new Set();
    this.yieldedKseIds = new Set();
    this.winCpuByPid = new Map();
    this.winDiskByPid = new Map();
    this.winNetByPid = new Map();
    this.busyTicksHistory.length = 0;
    this.deadlineWindows.clear();
    this.flushDaemonKseId = null;
    this.reclaimDaemonKseId = null;
    this.pendingCompactAdvice = null;

    // 重建同步原语与策略引擎：开关合并规则为“策略组预设开关打底 + 用户 policySwitches 逐项覆盖”，并同步传入 kConfig 与组标识。
    this.sync = new SyncIpc();
    this.policy = new PolicyEngine({
      switches: {
        ...getPolicyPreset(this.cfg.policyGroup).switches,
        ...(this.cfg.policySwitches ?? {}),
      },
      kConfig: this.cfg.kConfig,
      groupId: this.cfg.policyGroup,
    });
    this.devices = new VirtualDevices();
    // 设备事件统一汇入 emitKernelEvent 单总线；页缓存 LRU 回收门控绑定策略开关 enable_anchor_bind（锚点绑定开启时才允许用缓存页腾内存）。
    this.devices.setEventSink((ev) => this.emitKernelEvent(ev));
    this.devices.setLruReclaimGate(() => this.policy.getSwitches().enable_anchor_bind);

    const preset = getPolicyPreset(this.cfg.policyGroup);
    // 读取策略组预设的分区池模式；kConfig=2（双区）时回退分区取 Z_SLOW，其余多区配置取 Z_NORMAL。
    const poolMode = preset.poolMode;
    const fallbackZoneId: ZoneId = this.cfg.kConfig === 2 ? 'Z_SLOW' : 'Z_NORMAL';
    // 向 M 注入跨模块回调：分配决策优先用外部覆写函数（测试夹具用），否则走 policy.decide；M 的所有事件与页缓存回收需求都通过回调桥接到 K。
    const deps: MemoryDeps = {
      poolMode,
      fallbackZoneId,
      isAnchorReclaimEnabled: () => this.policy.getSwitches().enable_anchor_bind,
      getPolicySwitches: () => this.policy.getSwitches(),
      emitMonitorEvent: (ev) => this.emitKernelEvent(ev),
      getCurrentAllocCallOrdinals: (siteId) => this.queryCurrentOrdinals(siteId),
      decideAllocation: (req, zones, pressure) => {
        const override = this.decideAllocationOverrideOpt;
        if (override) return override(req, zones, pressure, (siteId) => this.queryCurrentOrdinals(siteId));
        return this.policy.decide(req, zones, pressure);
      },
      reclaimCleanPageCache: (targetFrames) => this.devices.reclaimCleanPageCache(targetFrames),
      getProcessPageTable: (pid) => this.memory.getProcessPageTable(pid),
    };
    // 创建 M 后立即调用 bindMemory 回绑到设备层，使设备 IRQ1 解钉、socket 缓冲释放能反向调用 M 的内部接口。
    this.memory = new MemoryManager(this.cfg.totalFrames, deps, {
      groupId: this.cfg.policyGroup,
      kConfig: this.cfg.kConfig,
    });
    this.devices.bindMemory(this.memory);
    // 内核债务钩子防双计规则：M 在给 KSE 记债时会先调 chargeKseDebt 再自行调 addKernelDebtTotal，所以 chargeKseDebt 回调只加单 KSE 的 kernelDebtTicks，绝不重复累加全局总账。
    this.memory.setKernelDebtHooks({
      chargeKseDebt: (kseId, ticks) => {
        // M 在调用 chargeKseDebt 后会另行调用 addKernelDebtTotal，这里只累加 KSE 自身债务
        const kse = this.threads?.getKse(kseId);
        if (kse) kse.kernelDebtTicks += ticks;
      },
      addKernelDebtTotal: (ticks) => {
        this.kernelGlobalDebtTotal += ticks;
      },
    });
    // 记录 M 的分配决策到 decisionLog 并裁剪至最新 200 条（决策为空表示无决策发生则跳过），供快照展示选区原因。
    this.memory.setDecisionListener((pid, tick, decision: AllocDecision | null, _sizeBytes) => {
      if (!decision) return;
      this.decisionLog.push({
        tick, pid, zoneId: decision.targetZoneId, reasonCode: decision.reasonCode, reasonText: decision.reasonText,
      });
      if (this.decisionLog.length > 200) this.decisionLog.splice(0, this.decisionLog.length - 200);
    });

    // 实例化全新的 PCB 表、线程表、第一级 KSE 调度器（带核数/时间片/算法）与第二级 UCB 调度器，彻底隔离上一次运行的执行流。
    this.processes = new ProcessTable();
    this.threads = new ThreadTable();
    this.scheduler = new Scheduler(this.cfg.cpuCount, this.cfg.quantumTicks, this.cfg.schedulerAlgorithm);
    this.dispatcher = new UltDispatcher();

    // 同步重建自然释放表、20 tick 派生重试队列与世界桥状态，确保跨场景不残留旧桶或旧重试闭包。
    this.naturalFree = new NaturalFreeTable();
    this.spawnQueue = new PendingSpawnQueue(20);
    this.world = new WorldBridgeState();

    // 脚本表：先装载全部内置模板，再装载用户手工 loadScript 的脚本
    // 先装载全部内置模板的编译函数，再把用户脚本编译覆盖/追加进去，最后构造绑定新脚本表的解释器实例。
    this.scripts = new Map();
    for (const [name, instrs] of Object.entries(getAllTemplates())) {
      this.scripts.set(name, loadFunction(instrs));
    }
    for (const [name, instrs] of this.userScripts.entries()) {
      this.scripts.set(name, loadFunction(instrs));
    }
    this.interpreter = new Interpreter(this.scripts);

    // 内置辅助脚本（在线注入/手工扰动用，生命周期长或短寿由脚本本身决定）
    // 安装内核内置辅助脚本（在线扰动用），最后按 backgroundDaemons 开关决定是否创建后台写回与回收守护线程。
    this.installBuiltInAuxScripts();

    if (this.cfg.backgroundDaemons) this.createBackgroundDaemons();
  }

  private installBuiltInAuxScripts(): void {
    const aux: Record<string, MicroInstr[]> = {
      // 三个内置辅助脚本定位：__burst_short 分配 256B 睡 90 tick 后释放退出；__unknown_prog 行为不规则供未知画像识别；__disk_burst 循环 40 次分配+读盘+释放制造磁盘高峰。
      __burst_short: [
        { op: 'MALLOC', size: 256, saveAs: 'burst_buf' },
        { op: 'SLEEP', ticks: 90 },
        { op: 'FREE', varName: 'burst_buf' },
        { op: 'EXIT' },
      ],
      __unknown_prog: [
        { op: 'MALLOC', size: 512, saveAs: 'unknown_buf' },
        { op: 'SLEEP', ticks: 70 },
        { op: 'FREE', varName: 'unknown_buf' },
        { op: 'SLEEP', ticks: 40 },
      ],
      __disk_burst: [
        { op: 'OPEN', fileKey: 'inject_disk_file', saveFdAs: 'fd_inject' },
        {
          op: 'LOOP', times: 40, body: [
            { op: 'MALLOC', size: 512, saveAs: 'io_buf' },
            { op: 'IO_READ', fdVar: 'fd_inject', size: 512 },
            { op: 'FREE', varName: 'io_buf' },
          ],
        },
        { op: 'EXIT' },
      ],
    };
    for (const [name, instrs] of Object.entries(aux)) {
      // 仅当脚本表中不存在同名键时注册辅助脚本，避免意外覆盖同名的业务模板。
      if (!this.scripts.has(name)) this.scripts.set(name, loadFunction(instrs));
    }
  }

  private emitKernelEvent(ev: MonitorEvent): void {
    // 全局唯一事件总线：先喂 policy（内部路由 Monitor），再推入 UI 环形队列
    // 方案 §9.4 单总线铁律：所有内核监控事件只经此函数先喂 policy.onKernelEvent 再入 UI 环形队列（超 500 条删最旧），并同步累计 ALLOC/FREE 事件计数。
    this.policy.onKernelEvent(ev);
    this.uiEvents.push(ev);
    if (this.uiEvents.length > 500) this.uiEvents.splice(0, this.uiEvents.length - 500);
    if (ev.type === 'ALLOC') this.allocEventCount += 1;
    if (ev.type === 'FREE') this.freeEventCount += 1;
  }

  private createBackgroundDaemons(): void {
    // 分别创建写回守护 kflushd（首醒 tick=100）与回收守护 kreclaimd（首醒 tick=200）；入参末位的 100/200 是首次唤醒 tick 而非 KSE 优先级。
    this.flushDaemonKseId = this.createDaemonThread(KFLUSH_PID, 'kflushd', DAEMON_ARRIVAL_FLUSH, 100);
    this.reclaimDaemonKseId = this.createDaemonThread(KRECLAIM_PID, 'kreclaimd', DAEMON_ARRIVAL_RECLAIM, 200);
  }

  private createDaemonThread(pid: number, name: string, arrivalSeq: number, firstWakeTick: number): number | null {
    // 守护进程以 role=KERNEL_DAEMON、isKernelProcess=true、priority=9 建 PCB 与 KTHREAD 类型的 KSE，并登记其 arrivalSeq。
    const pcb = this.processes.create({
      pid, programName: name, role: 'KERNEL_DAEMON', isKernelProcess: true, priority: 9,
    }, this.memory.getProcessPageTable(pid));
    const kse = this.threads.createKse(pcb, 'KTHREAD', this.cfg.rootSeed, arrivalSeq, 0, '', 0, 0);
    this.pidArrivalSeq.set(pid, arrivalSeq);
    // 预检有 4 页空闲帧才分配内核栈（守护无用户栈）；守护本身 0 创建债，直接置为 SLEEP 阻塞并指定首次唤醒时刻，发 EXEC/SPAWN 事件后等待定时唤醒。
    if (this.canAllocStackFrames(4)) {
      const stackBlock = this.sysAllocStack(kse, true, 4, null);
      if (stackBlock > 0) kse.kernelStackBlockId = stackBlock;
    }
    kse.kernelDebtTicks = 0;
    kse.state = 'BLOCKED';
    kse.blockReason = 'SLEEP';
    kse.blockUntilTick = firstWakeTick;
    kse.cpuId = -1;
    this.emitKernelEvent({
      type: 'EXEC', pid, programName: name, role: 'KERNEL_DAEMON', isKernelProcess: true, threadLibKind: 'KTHREAD', tick: this.currentTick,
    });
    this.emitKernelEvent({ type: 'SPAWN', pid, kseId: kse.kseId, model: 'KTHREAD', tick: this.currentTick });
    return kse.kseId;
  }

  // ---------------------------------------------------------------------------
  // 栈分配辅助（调用 sysAlloc 前预检可用片数，避免栈不足失败污染 initialStarveCount）
  // ---------------------------------------------------------------------------

  // 栈帧可用量预检：G3_QUOTA 配额模式下累加各配置分区私有空闲 pfn 数（不用全局池数，防止跨池超分），其余池模式直接查全局空闲帧池。
  private canAllocStackFrames(pages: number): boolean {
    if (pages <= 0) return true;
    const preset = getPolicyPreset(this.cfg.policyGroup);
    if (preset.poolMode === 'G3_QUOTA') {
      let avail = 0;
      for (const z of this.policy.getZonesConfig()) {
        avail += this.memory.getPrivateFreePfns(z.id).length;
      }
      return avail >= pages;
    }
    return this.memory.getFreePoolFrames() >= pages;
  }

  private sysAllocStack(kse: KSE, isKernelStack: boolean, pages: 2 | 4, creatorUtid: number | null): number {
    // 栈分配统一封装：先预检避免失败分配污染 initialStarveCount；内核栈按 4 页、用户栈按 2 页（每页 4096B）经 sysAlloc 申请，走专用栈通道且不绑业务锚点。
    if (!this.canAllocStackFrames(pages)) return 0;
    const outcome = this.memory.sysAlloc({
      pid: kse.pid,
      kseId: kse.kseId,
      creatorUtid,
      sizeBytes: pages * 4096,
      isShared: false,
      isKernelOwned: isKernelStack,
      isKernelStack,
      channel: isKernelStack ? 'KERNEL_STACK' : 'USER_STACK',
      allocSiteId: isKernelStack ? 'kernel_stack@kse_stack' : 'user_stack@ucb_stack',
      anchor: null,
      tick: this.currentTick,
    });
    return outcome.ok ? outcome.blockId : 0;
  }

  private tryAttachMainStacks(kse: KSE, needKernel: boolean, needUser: boolean): StackAttachRetry | null {
    // 主 KSE 双栈挂载：仅对当前 blockId 仍为 0 的栈尝试分配（已挂好的栈绝不重分），内核栈 4 页、用户栈 2 页。
    let missingKernel = false;
    let missingUser = false;
    if (needKernel && kse.kernelStackBlockId === 0) {
      const id = this.sysAllocStack(kse, true, 4, null);
      if (id > 0) kse.kernelStackBlockId = id;
      else missingKernel = true;
    }
    if (needUser && kse.userStackBlockId === 0) {
      const id = this.sysAllocStack(kse, false, 2, null);
      if (id > 0) kse.userStackBlockId = id;
      else missingUser = true;
    }
    // 栈全部挂齐返回 null；否则把缺失项打包成 20 tick 后重试的记录放入 stackAttachQueue，实现“先建进程、后补栈”。
    if (!missingKernel && !missingUser) return null;
    const retry: StackAttachRetry = {
      kseId: kse.kseId, needKernel: missingKernel, needUser: missingUser, nextRetryTick: this.currentTick + 20,
    };
    this.stackAttachQueue.push(retry);
    return retry;
  }

  private takeChildOrdinal(arrivalSeq: number): number {
    // 同 arrivalSeq 批次内的子流序号 spawnOrdinal 从 1 递增分配（0 留给主 KSE），保证 logicalTaskOrdinal=arrivalSeq*2^20+spawnOrdinal 唯一。
    const next = this.childOrdinalByArrival.get(arrivalSeq) ?? 1;
    this.childOrdinalByArrival.set(arrivalSeq, next + 1);
    return next;
  }

  // ---------------------------------------------------------------------------
  // 执行流创建公开 API
  // ---------------------------------------------------------------------------

  createProcess(
    programName: string, pid: number, priority = 5,
    opts?: {
      pureCarrier?: boolean; skipUserStackOnMain?: boolean; isKernelProcess?: boolean;
      role?: ProcessRole; workloadKind?: WorkloadKind; mainScriptFunc?: string;
      ppid?: number; threadLibKind?: ThreadModel; arrivalSeq?: number;
    },
  ): PCB {
    // 创建进程 PCB：传入页表句柄保证 K/M 共享同一组页表引用，角色默认 APP、非内核进程，优先级默认 5。
    const pcb = this.processes.create({
      pid,
      programName,
      ppid: opts?.ppid ?? 0,
      priority,
      role: opts?.role ?? 'APP',
      isKernelProcess: opts?.isKernelProcess ?? false,
      workloadHintForScenario: opts?.workloadKind,
    }, this.memory.getProcessPageTable(pid));

    // 确定本进程 arrivalSeq 并仅在尚未记录时写入 pidArrivalSeq，使同进程后续派生子流沿用同一首达序号。
    const arrivalSeq = opts?.arrivalSeq ?? this.nextOnlineArrivalSeq++;
    if (!this.pidArrivalSeq.has(pid)) this.pidArrivalSeq.set(pid, arrivalSeq);
    const mainScript = opts?.mainScriptFunc ?? 'main';
    // 创建主 KSE（model=PROCESS_MAIN、spawnOrdinal=0），脚本入口取 mainScriptFunc（默认 main）。
    const kse = this.threads.createKse(
      pcb, 'PROCESS_MAIN', this.cfg.rootSeed, this.pidArrivalSeq.get(pid) ?? arrivalSeq, 0, mainScript, 0, 0,
    );
    // 纯载体夹具（pureCarrier）或显式跳过用户栈时不给主 KSE 配用户栈；普通主 KSE 需要 4 页内核栈 + 2 页用户栈。
    const needUserStack = !(opts?.pureCarrier === true || opts?.skipUserStackOnMain === true);
    // 默认主 KSE 与普通执行流一致承担 15 tick 创建欠账；T1 纯载体夹具（pureCarrier）豁免创建债
    // 内核创建债规则：普通主 KSE 背 15 tick 内核创建欠账并等额累加全局债务总账；pureCarrier 纯载体豁免创建债以保证 T1 夹具预算严格可控。
    kse.kernelDebtTicks = opts?.pureCarrier ? 0 : 15;
    if (kse.kernelDebtTicks > 0) this.kernelGlobalDebtTotal += kse.kernelDebtTicks;
    kse.state = 'READY';
    // 挂主栈（缺栈时自动登记补挂重试），随后发送 EXEC 与 SPAWN 事件；主 KSE 已处于 READY，等待第一级调度器上核。
    this.tryAttachMainStacks(kse, true, needUserStack);

    this.emitKernelEvent({
      type: 'EXEC',
      pid,
      programName,
      role: pcb.role,
      isKernelProcess: pcb.isKernelProcess,
      threadLibKind: opts?.threadLibKind ?? 'KLT',
      tick: this.currentTick,
    });
    this.emitKernelEvent({ type: 'SPAWN', pid, kseId: kse.kseId, model: 'PROCESS_MAIN', tick: this.currentTick });
    return pcb;
  }

  private createKltInternal(
    pid: number, scriptFunc: string,
    opts: { arrivalSeq?: number; spawnOrdinal?: number; plannedHoldTicks?: number; initialDebt?: number; seed?: number } = {},
  ): KSE | null {
    // 创建 KLT 前校验目标进程存在；预检 4+2=6 页栈帧是否足够，不足立即返回 null（不建半成品 KSE、不污染饥饿计数）。
    const pcb = this.processes.get(pid);
    if (!pcb) throw new Error(`进程 ${pid} 不存在`);
    if (!this.canAllocStackFrames(4 + 2)) return null;
    // 确定 arrivalSeq（优先参数指定，其次进程已有首达序号，最后分配在线序号）与子流 spawnOrdinal，创建 model=KLT 的 KSE。
    const arrivalSeq = opts.arrivalSeq ?? this.pidArrivalSeq.get(pid) ?? this.nextOnlineArrivalSeq++;
    if (!this.pidArrivalSeq.has(pid)) this.pidArrivalSeq.set(pid, arrivalSeq);
    const spawnOrdinal = opts.spawnOrdinal ?? this.takeChildOrdinal(arrivalSeq);
    const kse = this.threads.createKse(
      pcb, 'KLT', opts.seed ?? this.cfg.rootSeed, arrivalSeq, spawnOrdinal, scriptFunc, 0, 0,
    );
    // 分别分配内核栈（4 页）与用户栈（2 页）；任一失败必须完整回滚：释放已分到的栈块、终止新 KSE 并从 PCB.kseIds 摘除，保证失败零残留。
    const ks = this.sysAllocStack(kse, true, 4, null);
    const us = this.sysAllocStack(kse, false, 2, null);
    if (ks === 0 || us === 0) {
      if (ks > 0) this.memory.kernelFreeInternal(ks, this.currentTick, 'EXIT_RECLAIM');
      if (us > 0) this.memory.kernelFreeInternal(us, this.currentTick, 'EXIT_RECLAIM');
      this.threads.terminateKse(kse.kseId);
      const idx = pcb.kseIds.indexOf(kse.kseId);
      if (idx >= 0) pcb.kseIds.splice(idx, 1);
      return null;
    }
    // 双栈齐备后回填栈块号，写入初始内核债务（默认 0，可由世界夹具指定）并同步全局债务总账，补满剩余时间片并置 READY、发 SPAWN 事件。
    kse.kernelStackBlockId = ks;
    kse.userStackBlockId = us;
    kse.kernelDebtTicks = opts.initialDebt ?? 0;
    if (kse.kernelDebtTicks > 0) this.kernelGlobalDebtTotal += kse.kernelDebtTicks;
    kse.remainingQuantumTicks = this.cfg.quantumTicks;
    kse.state = 'READY';
    // 若计划给定了持有 tick 数，写入执行流局部变量供脚本读取，不影响五态与调度资格。
    if (opts.plannedHoldTicks !== undefined) {
      kse.execContext.localVars.set('__plannedHoldTicks', opts.plannedHoldTicks);
    }
    this.emitKernelEvent({ type: 'SPAWN', pid, kseId: kse.kseId, model: 'KLT', tick: this.currentTick });
    return kse;
  }

  private createLwpCarrierInternal(
    pid: number, scriptFunc: string, opts: { arrivalSeq?: number; groupTag?: string } = {},
  ): KSE | null {
    // 创建 LWP 载体：若 pid 尚无进程则先建默认进程壳；预检 4 页内核栈帧（LWP 载体本身只需内核栈）。
    const pcb = this.processes.get(pid) ?? this.createProcess(opts.groupTag ?? `LWP_${pid}`, pid, 5);
    if (!this.canAllocStackFrames(4)) return null;
    const arrivalSeq = opts.arrivalSeq ?? this.pidArrivalSeq.get(pid) ?? this.nextOnlineArrivalSeq++;
    if (!this.pidArrivalSeq.has(pid)) this.pidArrivalSeq.set(pid, arrivalSeq);
    const spawnOrdinal = this.takeChildOrdinal(arrivalSeq);
    // LWP 载体 KSE 的 model 标记为 LWP，用户栈块号固定为 0（它承载的 UCB 各自持有自己的用户栈）。
    const kse = this.threads.createKse(pcb, 'LWP', this.cfg.rootSeed, arrivalSeq, spawnOrdinal, scriptFunc, 0, 0);
    const ks = this.sysAllocStack(kse, true, 4, null);
    if (ks === 0) {
      this.threads.terminateKse(kse.kseId);
      const idx = pcb.kseIds.indexOf(kse.kseId);
      if (idx >= 0) pcb.kseIds.splice(idx, 1);
      return null;
    }
    // LWP 载体无内核创建债（kernelDebtTicks=0），补满时间片、设 ultDispatcherPid=pid（使调度时走二级 UCB 分派而非自身脚本），置 READY 并发 SPAWN。
    kse.kernelStackBlockId = ks;
    kse.userStackBlockId = 0;
    kse.kernelDebtTicks = 0;
    kse.remainingQuantumTicks = this.cfg.quantumTicks;
    kse.ultDispatcherPid = pid;
    kse.state = 'READY';
    this.emitKernelEvent({ type: 'SPAWN', pid, kseId: kse.kseId, model: 'LWP', tick: this.currentTick });
    return kse;
  }

  private createUcbInternal(
    pid: number, carrierKseId: number, model: 'ULT' | 'FIBER', scriptFunc: string,
    opts: { arrivalSeq?: number; spawnOrdinal?: number; plannedHoldTicks?: number; seed?: number } = {},
  ): UCB | null {
    // 创建 UCB 前校验宿主 KSE 存在且未退出；仅 ULT 预检 2 页用户栈帧（Fiber 复用宿主上下文、0 用户栈故无需预检）。
    const carrier = this.threads.getKse(carrierKseId);
    if (!carrier || carrier.state === 'TERMINATED') throw new Error(`宿主 KSE ${carrierKseId} 不存在或已退出`);
    if (model === 'ULT' && !this.canAllocStackFrames(2)) return null;
    const arrivalSeq = opts.arrivalSeq ?? this.pidArrivalSeq.get(pid) ?? this.nextOnlineArrivalSeq++;
    if (!this.pidArrivalSeq.has(pid)) this.pidArrivalSeq.set(pid, arrivalSeq);
    const spawnOrdinal = opts.spawnOrdinal ?? this.takeChildOrdinal(arrivalSeq);
    // 创建绑定到 carrierKseId 的 UCB（model 为 ULT 或 FIBER，boundKseId 此后永不改变）。
    const ucb = this.threads.createUcb(pid, carrierKseId, model, opts.seed ?? this.cfg.rootSeed, arrivalSeq, spawnOrdinal, scriptFunc, 0);
    // 为 ULT 分配 2 页用户栈并传入 creatorUtid=ucb.utid（记录创建者归属）；分配失败立即终止该 UCB 并返回 null 交给上层重试。
    if (model === 'ULT') {
      const us = this.sysAllocStack(carrier, false, 2, ucb.utid);
      if (us === 0) {
        this.threads.terminateUcb(ucb.utid);
        return null;
      }
      ucb.userStackBlockId = us;
    } else {
      // Fiber 不分配独立用户栈块，userStackBlockId 固定为 0；随后设置宿主 ultDispatcherPid=pid 启用二级调度分派。
      ucb.userStackBlockId = 0;
    }
    carrier.ultDispatcherPid = pid;
    if (opts.plannedHoldTicks !== undefined) {
      ucb.execContext.localVars.set('__plannedHoldTicks', opts.plannedHoldTicks);
    }
    return ucb;
  }

  private enqueueExternalSpawn(
    key: string, arrivalSeq: number,
    retry: (tick: number) => boolean,
  ): void {
    // 把外部派生请求推入全局 PendingSpawnQueue：enqueueTick 记当前 tick，默认 20 tick 后由 processRetries 按 arrivalSeq 次序只针对队首重试。
    this.spawnQueue.push({
      key, arrivalSeq, enqueueTick: this.currentTick, retry,
    });
  }

  createKlt(pid: number, scriptFunc: string, seed = this.cfg.rootSeed): number {
    // createKlt 立即尝试建一次：成功返回 kseId；栈不足则封装重试闭包入全局重试队列并返回 -1 告知调用方已进入排队。
    const built = this.createKltInternal(pid, scriptFunc, { seed });
    if (built) return built.kseId;
    // 重试闭包捕获固定 arrivalSeq（保证重试建成时沿用首次请求的逻辑序号）并用 done 布尔量确保闭包至多成功创建一次。
    const seq = this.pidArrivalSeq.get(pid) ?? this.nextOnlineArrivalSeq++;
    if (!this.pidArrivalSeq.has(pid)) this.pidArrivalSeq.set(pid, seq);
    let done = false;
    this.enqueueExternalSpawn(`klt-${pid}-${this.currentTick}-${seq}`, seq, () => {
      if (done) return true;
      const kse = this.createKltInternal(pid, scriptFunc, { seed, arrivalSeq: seq });
      if (!kse) return false;
      done = true;
      return true;
    });
    return -1;
  }

  createUlt(pid: number, boundKseId: number, scriptFunc: string, seed = this.cfg.rootSeed): number {
    // createUlt 立即尝试创建 ULT（含 2 页用户栈），失败进入统一 UCB 重试队列并返回 -1。
    const ucb = this.createUcbInternal(pid, boundKseId, 'ULT', scriptFunc, { seed });
    if (ucb) return ucb.utid;
    return this.enqueueUcbRetry(pid, boundKseId, 'ULT', scriptFunc);
  }

  createFiber(pid: number, boundKseId: number, scriptFunc: string, seed = this.cfg.rootSeed): number {
    // createFiber 因不占用户栈通常立即建成；若未建成则返回 -1（Fiber 不进栈重试队列）。
    const ucb = this.createUcbInternal(pid, boundKseId, 'FIBER', scriptFunc, { seed });
    return ucb ? ucb.utid : -1;
  }

  private enqueueUcbRetry(pid: number, carrierKseId: number, model: 'ULT' | 'FIBER', scriptFunc: string): number {
    // enqueueUcbRetry 的闭包同样用 done 防重：每次重试调用 createUcbInternal，直到成功返回 true 使该项从队首弹出。
    const seq = this.pidArrivalSeq.get(pid) ?? this.nextOnlineArrivalSeq++;
    if (!this.pidArrivalSeq.has(pid)) this.pidArrivalSeq.set(pid, seq);
    let done = false;
    this.enqueueExternalSpawn(`ucb-${pid}-${carrierKseId}-${this.currentTick}`, seq, () => {
      if (done) return true;
      const ucb = this.createUcbInternal(pid, carrierKseId, model, scriptFunc, {});
      if (!ucb) return false;
      done = true;
      return true;
    });
    return -1;
  }

  spawnKlt(
    pid: number, scriptFunc: string,
    opts?: { arrivalSeq?: number; plannedHoldTicks?: number },
  ): number | null {
    // spawnKlt 支持外部传入 arrivalSeq 与计划持有时长（供 spawnPlan 精确对齐到达批次）；立即创建失败时把带同一 arrivalSeq 的重试闭包入队并返回 null。
    const kse = this.createKltInternal(pid, scriptFunc, {
      arrivalSeq: opts?.arrivalSeq, plannedHoldTicks: opts?.plannedHoldTicks,
    });
    if (kse) return kse.kseId;
    const seq = opts?.arrivalSeq ?? this.pidArrivalSeq.get(pid) ?? this.nextOnlineArrivalSeq++;
    if (!this.pidArrivalSeq.has(pid)) this.pidArrivalSeq.set(pid, seq);
    let done = false;
    this.enqueueExternalSpawn(`spawkt-${pid}-${this.currentTick}-${seq}`, seq, () => {
      if (done) return true;
      const built = this.createKltInternal(pid, scriptFunc, {
        arrivalSeq: seq, plannedHoldTicks: opts?.plannedHoldTicks,
      });
      if (!built) return false;
      done = true;
      return true;
    });
    return null;
  }

  spawnLwp(pid: number, scriptFunc: string): number {
    // spawnLwp 立即尝试创建 LWP 载体 KSE，栈不足时进全局重试队列并返回 -1，成功后返回载体 kseId。
    const kse = this.createLwpCarrierInternal(pid, scriptFunc);
    if (kse) return kse.kseId;
    const seq = this.pidArrivalSeq.get(pid) ?? this.nextOnlineArrivalSeq++;
    let done = false;
    this.enqueueExternalSpawn(`lwp-${pid}-${this.currentTick}`, seq, () => {
      if (done) return true;
      const built = this.createLwpCarrierInternal(pid, scriptFunc);
      if (!built) return false;
      done = true;
      return true;
    });
    return -1;
  }

  spawnKthread(scriptFunc: string, pid?: number): number {
    // spawnKthread 未指定 pid 时自动挑选 800,000 以上的空闲 pid 建立 KERNEL_DAEMON 进程壳并发 EXEC 事件，再在其中派生唯一一个 KTHREAD。
    if (pid === undefined) {
      let targetPid = 800_000 + this.threads.countAllKses() + this.spawnQueue.size;
      while (this.processes.get(targetPid)) targetPid += 1;
      this.processes.create({
        pid: targetPid, programName: `KernelThread_${targetPid}`, priority: 5,
        role: 'KERNEL_DAEMON', isKernelProcess: true,
      }, this.memory.getProcessPageTable(targetPid));
      this.emitKernelEvent({
        type: 'EXEC', pid: targetPid, programName: `KernelThread_${targetPid}`,
        role: 'KERNEL_DAEMON', isKernelProcess: true, threadLibKind: 'KTHREAD', tick: this.currentTick,
      });
      const created = this.createKthreadInPid(targetPid, scriptFunc);
      return created ? created.kseId : -1;
    }
    const targetPid = pid;
    // 指定 pid 时直接在该进程内建 KTHREAD（若进程不存在 createKthreadInPid 会补建进程壳）；立即失败则入全局重试队列等待 20 tick 重试。
    const built = this.createKthreadInPid(targetPid, scriptFunc);
    if (built) return built.kseId;
    const seq = this.pidArrivalSeq.get(targetPid) ?? this.nextOnlineArrivalSeq++;
    let done = false;
    this.enqueueExternalSpawn(`kthread-${targetPid}-${this.currentTick}`, seq, () => {
      if (done) return true;
      const kse = this.createKthreadInPid(targetPid!, scriptFunc);
      if (!kse) return false;
      done = true;
      return true;
    });
    return -1;
  }

  private createKthreadInPid(pid: number, scriptFunc: string): KSE | null {
    // createKthreadInPid 只需 4 页内核栈；先预检物理帧再建进程壳/KSE，避免栈不足时留下只有空壳 PCB 的半成品。
    if (!this.canAllocStackFrames(4)) return null;
    let pcb = this.processes.get(pid);
    // 若目标 pid 尚无 PCB 则补建内核守护角色进程壳；随后创建 KTHREAD KSE 并只分配内核栈（userStackBlockId=0），0 创建债、补满时间片、置 READY。
    if (!pcb) {
      // 直接创建不带额外线程的进程壳，确保 spawnKthread 只产生一个执行 scriptFunc 的 KTHREAD KSE
      pcb = this.processes.create({
        pid, programName: `KernelThread_${pid}`, priority: 5, role: 'KERNEL_DAEMON', isKernelProcess: true,
      }, this.memory.getProcessPageTable(pid));
      this.emitKernelEvent({
        type: 'EXEC', pid, programName: `KernelThread_${pid}`,
        role: 'KERNEL_DAEMON', isKernelProcess: true, threadLibKind: 'KTHREAD', tick: this.currentTick,
      });
    }
    const arrivalSeq = this.pidArrivalSeq.get(pid) ?? this.nextOnlineArrivalSeq++;
    const kse = this.threads.createKse(
      pcb, 'KTHREAD', this.cfg.rootSeed, arrivalSeq, this.takeChildOrdinal(arrivalSeq), scriptFunc, 0, 0,
    );
    const ks = this.sysAllocStack(kse, true, 4, null);
    // 内核栈分配失败时立即终止刚创建的 KSE 并返回 null，保证失败不残留 READY 空壳 KSE。
    if (ks === 0) {
      this.threads.terminateKse(kse.kseId);
      return null;
    }
    kse.kernelStackBlockId = ks;
    kse.userStackBlockId = 0;
    kse.kernelDebtTicks = 0;
    kse.remainingQuantumTicks = this.cfg.quantumTicks;
    kse.state = 'READY';
    this.emitKernelEvent({ type: 'SPAWN', pid: pcb.pid, kseId: kse.kseId, model: 'KTHREAD', tick: this.currentTick });
    return kse;
  }

  spawnUcb(pid: number, carrierKseId: number, model: 'ULT' | 'FIBER', scriptFunc: string): number {
    // spawnUcb 统一入口：按模型分发到 createUlt（走 ULT 栈重试）或 createFiber。
    return model === 'ULT'
      ? this.createUlt(pid, carrierKseId, scriptFunc)
      : this.createFiber(pid, carrierKseId, scriptFunc);
  }

  // ---------------------------------------------------------------------------
  // 终止与进程退出资源回收
  // ---------------------------------------------------------------------------

  terminateKse(kseId: number): void {
    // 公开终止入口幂等：KSE 不存在或已是 TERMINATED 直接返回，防止重复释放栈块与重复统计完成数。
    const kse = this.threads.getKse(kseId);
    if (!kse || kse.state === 'TERMINATED') return;
    const pid = kse.pid;
    // 连带终止绑定在该 KSE 上的非终止 UCB
    // 载体死亡连带终止：先终止所有绑定在该 KSE 上的非终止 UCB（用户级线程无法脱离死载体独立运行），再终止 KSE 自身。
    for (const ucb of this.threads.ucbsByCarrier(kseId)) {
      this.terminateUcbEntity(ucb);
    }
    // 本体资源回收后清理二级调度器载体游标与 DMA 暂存块缓存索引，最后调 afterEntityTermination 判断进程是否已无人存活需整体收尾。
    this.terminateKseSelf(kse);
    this.dispatcher.resetCarrier(kseId);
    this.dmaStagingByCarrier.delete(kseId);
    this.afterEntityTermination(pid);
  }

  terminateUcb(utid: number): void {
    const ucb = this.threads.getUcb(utid);
    // 单独终止 UCB：清理本体资源与宿主代理标记后，仅刷新所属进程的状态派生（只要进程还有其他存活 KSE，进程本身不退出）。
    if (!ucb || ucb.state === 'TERMINATED') return;
    this.terminateUcbEntity(ucb);
    this.afterEntityTermination(ucb.pid);
  }

  private terminateUcbEntity(ucb: UCB): void {
    // UCB 本体终止内部守卫：任何路径进入都保证同一 UCB 只被清扫一次。
    if (ucb.state === 'TERMINATED') return;
    const ucbTag = `${ucb.pid}:u${ucb.utid}`;
    // 退出补偿：若本流已被唤醒但还没完成 resumeBlockedCall 收尾（资源已移交、现场待恢复），先退回未消费资源再清场
    this.compensateUnconsumedWakeOnExit(ucb.state, ucb.execContext, ucb.pid, ucbTag);
    // 以 UCB 标签 `${pid}:u${utid}` 调 sync.exit：其持有的锁转 ORPHANED（不唤醒等待者），自身从信号量与队列等待队列中移除，随后清空持锁集。
    this.sync.exit(ucbTag, ucb.heldMutexIds);
    ucb.heldMutexIds.clear();
    // 释放 UCB 的用户栈物理块（kernelFreeInternal，原因 EXIT_RECLAIM）并置 0；再通知 M 释放该 holderTag 名下所有遗留未 free 的业务块。
    if (ucb.userStackBlockId > 0) {
      this.memory.kernelFreeInternal(ucb.userStackBlockId, this.currentTick, 'EXIT_RECLAIM');
      ucb.userStackBlockId = 0;
    }
    this.memory.releaseExitResourcesForHolder(`${ucb.pid}:u${ucb.utid}`, this.currentTick);
    // 若宿主 KSE 正替该 UCB 承担阻塞（blockedOnBehalfOfUtid 相等），解除代理标记：若宿主仍处于 BLOCKED 则恢复为 READY 交回调度器，避免宿主随已死 UCB 永久卡死。
    const carrier = this.threads.getKse(ucb.boundKseId);
    if (carrier && carrier.blockedOnBehalfOfUtid === ucb.utid) {
      // 目标 UCB 已退出：宿主若仍处 BLOCKED 且仅因等待它则解封回 READY 做清理收尾
      carrier.blockedOnBehalfOfUtid = null;
      if (carrier.state === 'BLOCKED') {
        carrier.state = 'READY';
        carrier.blockReason = null;
        carrier.blockUntilTick = -1;
        carrier.waitingMutexId = null;
      }
    }
    // 所有物理帧、锁与宿主关联清理完毕后，最后由线程表把 UCB 五态置为 TERMINATED 并清阻塞字段与遗留阻塞现场。
    ucb.execContext.pendingOp = null;
    this.threads.terminateUcb(ucb.utid);
  }

  /**
   * 补偿“唤醒已发生、恢复收尾未执行”窗口内退出造成的资源丢失（仅处理 state === 'READY' 且挂 BLOCKING_SYSCALL pendingOp 的流）：
   * - SEM_WAIT：semPost 直接移交许可（count 不增），退出前把本流未消费的许可退回信号量并唤醒下一位等待者；
   * - POP_Q：PUSH_Q 已把队首弹出唤醒但块仍归队列，退出前递补唤醒下一位等待者去取（若块已被抢，被唤醒者会走抢空重挂继续排队）。
   * 仍处 BLOCKED 排队态的普通阻塞流资源尚未移交，由 sync.exit 常规移出等待队列，不做补偿。
   */
  private compensateUnconsumedWakeOnExit(state: KSE['state'], ctx: ExecContext, pid: number, tag: string): void {
    const op = ctx.pendingOp;
    if (!op || op.kind !== 'BLOCKING_SYSCALL' || state !== 'READY') return;
    if (op.syscallName === 'SEM_WAIT') {
      const semName = String(op.argSnapshot.semName ?? '');
      const semRec = this.sync.semaphores.get(SyncIpc.mutexKey(pid, semName));
      // 防御：仅当本 tag 确实已从等待队列移出（确实拿到许可而非仍在排队）时才退还一个许可
      if (!semRec || !semRec.waitQueue.includes(tag)) {
        const nextTag = this.sync.semPost(pid, semName);
        if (nextTag !== null) this.wakeByTag(nextTag, 'SEM_WAIT', 0);
      }
    } else if (op.syscallName === 'POP_Q') {
      const queueName = String(op.argSnapshot.queueName ?? '');
      const wl = this.sync.queueWaiters.get(queueName);
      if (!wl || !wl.includes(tag)) {
        const nextTag = this.sync.dequeueQueueWaiter(queueName);
        if (nextTag !== undefined) this.wakeByTag(nextTag, 'POP_Q', null);
      }
    }
  }

  private terminateKseSelf(kse: KSE): void {
    // KSE 本体终止内部幂等守卫：确保栈释放与锁孤儿化只执行一次。
    if (kse.state === 'TERMINATED') return;
    const kseTag = `${kse.pid}:${kse.kseId}`;
    // 退出补偿：与 UCB 同规则，回收已移交但未在恢复阶段消费的许可/取货机会
    this.compensateUnconsumedWakeOnExit(kse.state, kse.execContext, kse.pid, kseTag);
    // 以 KSE 标签 `${pid}:${kseId}` 清理同步持有关系（孤儿锁入 ORPHANED、移出信号量/队列等待表）并清空 heldMutexIds。
    this.sync.exit(kseTag, kse.heldMutexIds);
    kse.heldMutexIds.clear();
    // 分别释放 KSE 的内核栈与用户栈物理块（EXIT_RECLAIM）并立即把块号归零防二次释放（LWP 用户栈本为 0 自动跳过）。
    if (kse.kernelStackBlockId > 0) {
      this.memory.kernelFreeInternal(kse.kernelStackBlockId, this.currentTick, 'EXIT_RECLAIM');
      kse.kernelStackBlockId = 0;
    }
    if (kse.userStackBlockId > 0) {
      this.memory.kernelFreeInternal(kse.userStackBlockId, this.currentTick, 'EXIT_RECLAIM');
      kse.userStackBlockId = 0;
    }
    // 通知 M 按 holderTag=`${pid}:${kseId}` 回收该 KSE 名下其余未显式释放的业务块；随后从第一级调度器 CPU 槽位和就绪队列摘除并置 TERMINATED。
    this.memory.releaseExitResourcesForHolder(`${kse.pid}:${kse.kseId}`, this.currentTick);
    this.scheduler.blockOrRemove(kse);
    kse.execContext.pendingOp = null;
    this.threads.terminateKse(kse.kseId);
  }

  private afterEntityTermination(pid: number): void {
    const pcb = this.processes.get(pid);
    if (!pcb) return;
    // 统计本进程剩余“非终止且非世界直驱”的 KSE 与未终止 UCB：只有两者皆空且未进 finalizedProcesses 才做整进程一次性终结清算。
    const remainingKse = this.threads.byPid(pid).filter((k) => k.state !== 'TERMINATED' && !k.worldDriven);
    const remainingUcb = this.threads.ucbsByPid(pid).filter((u) => u.state !== 'TERMINATED');
    if (remainingKse.length === 0 && remainingUcb.length === 0 && !this.finalizedProcesses.has(pid)) {
      // 先加 finalizedProcesses 幂等闸再执行清算：写退出 tick、关闭全部 fd（触发缓存锚点回收）、释放进程级内存资源、清理本进程同步原语。
      this.finalizedProcesses.add(pid);
      pcb.exitTick ??= this.currentTick;
      this.devices.closeAllForProcess(pcb, this.currentTick);
      this.memory.releaseProcessResources(pid, this.currentTick);
      this.sync.releaseProcessSync(pid);
      // 以全 TERMINATED 子状态派生并强制固定 pcb.state=TERMINATED；若仍有存活执行流则走 else 分支只刷新派生态与持锁汇总，绝不提前释放进程资源。
      this.processes.deriveState(pid, ['TERMINATED'], this.currentTick);
      pcb.state = 'TERMINATED';
    } else {
      this.refreshPidStatesAndMutexes(pid);
    }
  }

  terminateProcess(pid: number): void {
    const pcb = this.processes.get(pid);
    if (!pcb) return;
    // 整进程终止：先终止所有存活 KSE（各自已连带清理其 UCB），再兜底清理残余 UCB，随后关闭该进程全部文件/socket fd。
    for (const kse of this.threads.byPid(pid)) {
      if (kse.state !== 'TERMINATED') {
        this.terminateKse(kse.kseId);
      }
    }
    for (const ucb of this.threads.ucbsByPid(pid)) {
      if (ucb.state !== 'TERMINATED') this.terminateUcbEntity(ucb);
    }
    this.devices.closeAllForProcess(pcb, this.currentTick);
    // 进程级内存资源通过 finalizedProcesses 保证只释放一次；同时清理进程同步原语并剔除属于本进程 KSE 的栈补挂重试项。
    if (!this.finalizedProcesses.has(pid)) {
      this.memory.releaseProcessResources(pid, this.currentTick);
      this.finalizedProcesses.add(pid);
    }
    this.sync.releaseProcessSync(pid);
    this.stackAttachQueue = this.stackAttachQueue.filter((item) => this.threads.getKse(item.kseId)?.pid !== pid);
    // 记录退出 tick（已有值不覆盖）并把 PCB 五态派生并锁定为 TERMINATED，释放 ProcessResources 公开接口直接复用本流程。
    pcb.exitTick ??= this.currentTick;
    this.processes.deriveState(pid, ['TERMINATED'], this.currentTick);
    pcb.state = 'TERMINATED';
  }

  releaseProcessResources(pid: number): void {
    this.terminateProcess(pid);
  }

  // ---------------------------------------------------------------------------
  // 脚本装载、单步上下文推进与主时钟推进
  // ---------------------------------------------------------------------------

  loadScript(name: string, instrs: MicroInstr[]): void {
    // 热装载脚本：同时写入原始指令备份（供 reset/重载恢复）与编译后的函数表（供当前解释器立即执行）。
    this.userScripts.set(name, instrs);
    this.scripts.set(name, loadFunction(instrs));
  }

  stepContext(ctx: ExecContext, pid: number, kseId: number, utid: number | null): ExecutionStep {
    // 外部单步测试接口：载体不存在返回 BLOCKED；若指定了 UCB 但宿主正在替另一个 UCB 做内核阻塞代理（blockedOnBehalfOfUtid 不匹配），本 UCB 不得推进。
    const carrier = this.threads.getKse(kseId);
    if (!carrier) return 'BLOCKED';
    const ucb = utid !== null ? this.threads.getUcb(utid) : undefined;
    if (carrier.blockedOnBehalfOfUtid !== null && utid !== carrier.blockedOnBehalfOfUtid) return 'BLOCKED';
    const exec: Execution = ucb ? { carrier, ucb } : { carrier };
    // 推进一个微步：若返回 TERMINATED 则累加 completedTaskCount 并走完整退出清扫（按 UCB 或 KSE 粒度），否则刷新本进程派生五态与 mutexHeld 集合。
    const result = this.stepExecution(exec);
    if (result === 'TERMINATED') {
      this.completedTaskCount += 1;
      if (ucb) {
        this.terminateUcbEntity(ucb);
        this.afterEntityTermination(pid);
      } else {
        this.terminateKse(kseId);
      }
    } else {
      this.refreshPidStatesAndMutexes(pid);
    }
    return result;
  }

  step(ticks = 1): void {
    // 批量推进时钟：把 ticks 向下取整并钳制非负，逐 tick 调用 stepOneTick，保证所有按 tick 取模/比较的周期逻辑不多不漏。
    for (let i = 0; i < Math.max(0, Math.floor(ticks)); i += 1) {
      this.stepOneTick();
    }
  }

  private stepOneTick(): void {
    // 单 tick 主循环入口：先将全局时钟加 1，后续各阶段严格按编号顺序执行（先释放腾帧、再计划到达、再唤醒、再外设中断、最后调度执行与对账）。
    this.currentTick += 1;
    const tick = this.currentTick;

    // ① 世界自然到期释放桶（先删键、按 seq 升序）
    // 阶段 1 首步：处理本 tick 自然到期释放桶——先释放到期内存腾出物理片，为随后的新进程与新批次分配让出空间。
    this.processNaturalFree(tick);

    // ② 到点建进程 + 世界通道绑定 + 世界批次首次投递 + spawnPlan 到期派生
    // 阶段 1 计划投递：处理 createAtTick 建进程、绑定世界通道、批次首次分配与存量重试、spawnPlan 到期派生。
    this.deliverScheduledWorldArrivals(tick);

    // ③ 存量世界 OOM 重试 + 外部栈不足派生重试（FIFO 队首每 20 tick）+ 主 KSE 栈补挂 + 在线激励
    // 处理存量重试（全局派生重试队首每 20 tick 一次、主 KSE 缺栈补挂）；若用户调过到达率或短寿比例滑块，再注入额外在线激励任务。
    this.processRetries(tick);
    if (this.arrivalRatePermille !== 1000 || this.lifeRatioPermille !== 1000) this.injectOnlineArrival(tick);

    // ④ 常规 SLEEP 定时唤醒（跳过 WORLD_CHANNEL 与 blockUntilTick=-1）
    // 唤醒本 tick 到期的 SLEEP 执行流（严格跳过 WORLD_CHANNEL 与无限期阻塞），使其在阶段 3 调度前转入 READY。
    this.wakeSleepingEntities(tick);

    // 阶段 2：外设队列推进（磁盘 IRQ1 解钉并唤醒、网络 IRQ2）与后台守护周期任务
    // 阶段 2 外设与策略：推进磁盘/网络事件队列（IRQ1 解钉并唤醒、IRQ2 收集网络完成并唤醒）并运行 policy.onTick 获取整理建议。
    this.advanceDevicesAndPolicy(tick);

    // 阶段 3：多核两级调度与执行（含连带阻塞与截止时间统计）
    // 阶段 3 多核执行：第一级选核与切换债结算、1:1 偿还内核债务、二级 UCB 调度与指令执行、CPU 利用率及连带阻塞指标统计。
    this.scheduleAndRun(tick);

    // 收尾：PCB.state 派生、阻塞指标累计、每 20 tick SCHED_STAT、内存统计采样、相位轨迹采样
    // 本 tick 收尾对账：按全部子流状态派生 PCB 五态、累计 IO 阻塞指标、每 20 tick 发 SCHED_STAT、调用 M.onTick 采样并记录相位轨迹。
    this.finishTickBookkeeping(tick);
  }

  private processNaturalFree(tick: number): void {
    // 取出本 tick 到期的世界自然释放桶（takeDue 已先删 Map 键并按 seq 升序排好），逐项尝试定时释放。
    const due = this.naturalFree.takeDue(tick);
    for (const entry of due) {
      const block = this.memory.getBlock(entry.blockId);
      let requeued = false;
      // 释放前置校验：块仍存在未释放、且目标持有者仍持有该块（handleHolders 含 holderTag）才调 releaseNaturalByTimer，防止误释放已转手或已 free 的块。
      if (block && !block.freed && block.handleHolders.has(entry.holderTag)) {
        const released = this.memory.releaseNaturalByTimer(entry.blockId, entry.holderTag, tick);
        // 若因块仍被 DMA 钉住等原因释放失败，则把该条目重新排到 tick+20 再试，并标记 requeued 防止误清变量。
        if (!released) {
          this.naturalFree.requeue(entry, tick + 20);
          requeued = true;
        }
      }
      // 安全清变量不变量：只有条目未被重排、且该局部变量当前存的仍恰好是这块 blockId 时才清零——若变量已被后续新分配覆盖成别的块号，绝不能误清新块引用。
      if (!requeued && entry.ctx.localVars.get(entry.varName) === entry.blockId) {
        entry.ctx.localVars.set(entry.varName, 0);
      }
    }

    // 旧版 scheduleNaturalFree 兼容路径
    // 旧版兼容释放路径：同样先验证块未释放且 ownerTag 仍在 handleHolders 中，再执行定时释放。
    for (const legacy of this.naturalFree.due(tick)) {
      const block = this.memory.getBlock(legacy.blockId);
      if (!block || block.freed || !block.handleHolders.has(legacy.ownerTag)) continue;
      this.memory.releaseNaturalByTimer(legacy.blockId, legacy.ownerTag, tick);
    }
  }

  private deliverScheduledWorldArrivals(tick: number): void {
    const plan = this.world.plan;
    // 未装载世界场景计划时直接跳过计划投递，保证纯手工 createProcess 测试不受世界桥干扰。
    if (!plan) return;

    // ① 本 tick createAtTick 到期的初始进程
    // 先创建本 tick createAtTick 到期的初始进程（尚未创建才建，保证幂等），随后在任何批次投递前完成通道绑定与延迟初始线程落地。
    for (const spec of this.world.processSpecsForTick(tick)) {
      if (!this.processes.get(spec.pid)) this.createProcessFromSpec(spec);
    }

    // 绑定本 tick 新建进程的世界通道与延迟初始线程（必须在任何批次投递之前）
    // 为本 tick 相关进程绑定世界通道 KSE 并冲刷暂存的 initialThreads：必须在批次分配之前做完，确保批次能找到对应通道代表 KSE。
    for (const spec of this.world.processSpecsForTick(tick)) {
      this.bindWorldChannelsForPid(spec.pid, plan.worldChannels);
      this.flushInitialThreadsForPid(spec.pid);
    }

    // ② batchArrivalPlan 首次投递：新任务先入列、立即首次尝试，与存量重试分开遍历
    // 把上一 tick 存活的在途世界分配任务快照存为 previousPending，并清空 worldAllocPending 容器——目的：把“本 tick 新到首次尝试”与“历史 OOM 到期重试”彻底隔离，新任务绝不混入本轮重试。
    const previousPending = this.world.worldAllocPending.filter((t) => !this.closedWorldTasks.has(t));
    this.world.worldAllocPending.length = 0;
    const newTasks: WorldAllocTask[] = [];

    // 遍历本 tick 到期的批次下标：已处理过的批次直接跳过（幂等闸），首次见则标记已处理。
    for (const batchIndex of this.world.batchesForTick(tick)) {
      if (this.world.processedBatchIndices.has(batchIndex)) continue;
      this.world.processedBatchIndices.add(batchIndex);
      const batch = plan.batchArrivalPlan[batchIndex];
      if (!batch) continue;
      // 解析本批次的世界通道代表 KSE，然后为批次内每个逻辑分配项生成独立任务（初始 retriesLeft=3，首次尝试时刻即当前 tick）。
      const channelKse = this.resolveChannelKse(batch);
      for (const item of batch.items) {
        // 每个逻辑分配任务在首次投递时计入 mallocMacroTotal（宏观分配请求分母）一次，后续重试绝不重复加总分母。
        this.mallocMacroTotal += 1;
        newTasks.push({
          batch, item, channelKseId: channelKse.kseId,
          retriesLeft: 3, nextAttemptTick: tick, firstAttemptDone: false,
        });
      }
    }
    // 首次尝试严格发生在 emitTick 当下
    // 对所有新任务立即在 emitTick 当下执行首次尝试（isFirstAttempt=true），严格满足方案“到达即首次尝试”约束。
    for (const task of newTasks) {
      this.execWorldLogicalAlloc(task, true);
    }

    // ③ 存量到期世界 OOM 重试（遍历旧快照，新任务绝不混入本轮重试）
    // 再遍历旧快照做存量到期重试：仅处理已完成过首次尝试且 nextAttemptTick 恰好等于当前 tick 的任务（isFirstAttempt=false）。
    for (const task of previousPending) {
      if (task.firstAttemptDone && task.nextAttemptTick === tick) {
        this.execWorldLogicalAlloc(task, false);
      }
    }
    // 统一汇总存活任务（去除已成功释放或宏拒绝关闭的任务，保持确定性次序）
    // 汇总本 tick 后仍需保留的任务：剔除已成功的或宏拒绝关闭（closedWorldTasks 标记）的任务，旧任务在前新任务在后保持确定次序写回。
    const merged = [...previousPending, ...newTasks].filter((t) => !this.closedWorldTasks.has(t));
    this.world.worldAllocPending.length = 0;
    this.world.worldAllocPending.push(...merged);

    // spawnPlan 到期派生（同 tick 按 arrivalSeq 升序、同 seq 保持计划顺序）
    // 最后处理本 tick 到期的 spawnPlan 派生项（world_bridge 已按 arrivalSeq 排好序），用 processedSpawnIndices 保证同一计划项只派生一次。
    for (const { item, index } of this.world.spawnsForTick(tick)) {
      if (this.world.processedSpawnIndices.has(index)) continue;
      this.world.processedSpawnIndices.add(index);
      this.deliverSpawnPlanItem(item, index);
    }
  }

  private readonly closedWorldTasks = new Set<WorldAllocTask>();

  private resolveChannelKse(batch: PlannedBatch): KSE {
    const pid = batch.pid;
    // resolveChannelKse：若批次所属进程尚未创建（如计划只有批次没有初始进程表项），兜底创建一个跑 host_idle_loop 的宿主进程并立即绑定其世界通道。
    if (!this.processes.get(pid)) {
      this.createProcessFromSpec({
        pid, programName: `WorldHost_${pid}`, role: 'APP', mainScriptFunc: 'host_idle_loop',
      });
      if (this.world.plan) this.bindWorldChannelsForPid(pid, this.world.plan.worldChannels);
    }
    // 优先复用已映射且未终止的通道代表 KSE；没有映射或原映射 KSE 已退出时，回退用该进程的主 KSE（kseIds[0]）并标记为世界通道。
    const mapped = this.world.getChannelKse(pid, batch.channelTag);
    if (mapped !== undefined) {
      const kse = this.threads.getKse(mapped);
      if (kse && kse.state !== 'TERMINATED') return kse;
    }
    const pcb = this.processes.get(pid)!;
    const main = this.threads.getKse(pcb.kseIds[0]!);
    if (main) {
      this.world.setChannelKse(pid, batch.channelTag, main.kseId);
      this.markChannelKse(main);
      return main;
    }
    // 连主 KSE 都不存在属于进程结构损坏，抛出带 pid 与通道标签的错误便于定位计划配置缺陷。
    throw new Error(`无法解析世界通道代表 KSE：pid=${pid}, channelTag=${batch.channelTag}`);
  }

  private markChannelKse(kse: KSE): void {
    // 把代表 KSE 标记为世界直驱：worldDriven=true 使第一级调度器永远跳过它；同时置 BLOCKED/WORLD_CHANNEL、blockUntilTick=-1（永不定时唤醒）、cpuId=-1 并从调度器摘除。
    kse.worldDriven = true;
    kse.state = 'BLOCKED';
    kse.blockReason = 'WORLD_CHANNEL';
    kse.blockUntilTick = -1;
    kse.cpuId = -1;
    // 债务口径调整：通道代表 KSE 不再参与普通调度还债，故把它身上残留的 kernelDebtTicks 从全局债务总账中扣回（总账钳制 >=0 防负数），再将其自身债务清零。
    this.kernelGlobalDebtTotal = Math.max(0, this.kernelGlobalDebtTotal - kse.kernelDebtTicks);
    kse.kernelDebtTicks = 0;
    this.scheduler.blockOrRemove(kse);
  }

  private bindWorldChannelsForPid(pid: number, channels: readonly WorldChannelSpec[]): void {
    // 按世界通道规格逐个为指定 pid 绑定代表 KSE；已有有效映射的通道只需重新确认其 worldDriven 标记。
    for (const ch of channels) {
      if (ch.pid !== pid) continue;
      const existing = this.world.getChannelKse(pid, ch.channelTag);
      if (existing !== undefined) {
        const kse = this.threads.getKse(existing);
        if (kse && kse.state !== 'TERMINATED') {
          this.markChannelKse(kse);
          continue;
        }
      }
      const pcb = this.processes.get(pid);
      if (!pcb) continue;
      // role=main 的通道直接绑定进程主 KSE（kseIds[0]）；其他角色通道则新建一个跑 host_idle_loop、0 创建债的 KLT 载体 KSE 作为专用通道宿主，再统一标记为 worldDriven。
      if (ch.role === 'main') {
        const main = this.threads.getKse(pcb.kseIds[0]!);
        if (main) {
          this.world.setChannelKse(pid, ch.channelTag, main.kseId);
          this.markChannelKse(main);
        }
      } else {
        const carrierKse = this.createKltInternal(pid, 'host_idle_loop', { initialDebt: 0 });
        if (carrierKse) {
          this.world.setChannelKse(pid, ch.channelTag, carrierKse.kseId);
          this.markChannelKse(carrierKse);
        }
      }
    }
  }

  private createProcessFromSpec(spec: InitialProcessSpec): PCB {
    // 初始进程的 arrivalSeq 取规则：pid 小于 1 亿时直接用 pid 作为到达序号（与计划生成端对齐）；超大 pid 退而用在线序号，传入创建时钳制在合法范围内。
    const arrivalSeq = spec.pid < 100_000_000 ? spec.pid : this.nextOnlineArrivalSeq++;
    const pcb = this.createProcess(spec.programName, spec.pid, spec.priority ?? 5, {
      ppid: spec.ppid,
      role: spec.role ?? (spec.isKernelProcess ? 'KERNEL_DAEMON' : 'APP'),
      isKernelProcess: spec.isKernelProcess ?? false,
      workloadKind: spec.workloadKind,
      mainScriptFunc: spec.mainScriptFunc ?? 'host_idle_loop',
      pureCarrier: spec.pureCarrier ?? false,
      skipUserStackOnMain: spec.skipUserStackOnMain ?? spec.pureCarrier ?? false,
      threadLibKind: 'KLT',
      arrivalSeq: arrivalSeq < 100_000_000 ? arrivalSeq : 99_000_000,
    });
    // 若规格要求把主 KSE 也纳入某个 LWP 载体组（T1 M:N 夹具常用）：设置主 KSE 的 ultDispatcherPid 启用二级调度，并按规格条件清掉多余用户栈块号引用。
    if (spec.includeMainInLwpGroupTag) {
      const main = this.threads.getKse(pcb.kseIds[0]!);
      if (main) {
        main.ultDispatcherPid = spec.pid;
        main.userStackBlockId = main.userStackBlockId > 0 && !spec.pureCarrier && !spec.skipUserStackOnMain
          ? main.userStackBlockId : 0;
        // 把主 KSE 的 kseId 插到该 LWP 组列表的最前面（unshift 且不重复插入），使后续 LWP_UCB 按组索引取载体时优先覆盖主载体。
        const key = this.world.lwpGroupKey(spec.pid, spec.includeMainInLwpGroupTag);
        const list = this.world.lwpGroups.get(key) ?? [];
        if (!list.includes(main.kseId)) list.unshift(main.kseId);
        this.world.lwpGroups.set(key, list);
      }
    }
    return pcb;
  }

  private deliverSpawnPlanItem(item: SpawnPlanItem, planIndex = 0): void {
    const pid = item.pid;
    // 派生计划项投递前确保目标进程存在：带 createProcess 规格按规格建进程；没有规格则兜底建一个 SpawnHost 进程壳跑空闲循环。
    if (item.createProcess && !this.processes.get(pid)) {
      const info = item.createProcess;
      this.createProcess(info.programName, pid, info.priority ?? 5, {
        role: info.role, isKernelProcess: info.isKernelProcess, workloadKind: info.workloadKind,
        mainScriptFunc: 'host_idle_loop', arrivalSeq: item.arrivalSeq,
      });
    } else if (!this.processes.get(pid)) {
      this.createProcess(`SpawnHost_${pid}`, pid, 5, { mainScriptFunc: 'host_idle_loop', arrivalSeq: item.arrivalSeq });
    }
    // 至少派生 1 个执行流（count 不足 1 按 1 处理）；先一次性对所有子序号 j=0..count-1 尝试创建。
    const count = Math.max(1, item.count);
    const remainingOrdinals: number[] = [];
    for (let j = 0; j < count; j += 1) remainingOrdinals.push(j);
    const left = this.spawnPlanFlows(item, remainingOrdinals);
    if (left.length > 0) {
      const pendingOrdinals = [...left];
      // 若首轮后仍有未建成的子序号（栈不足），把剩余 j 列表封装进全局派生重试队列（按 item.arrivalSeq 排序入队）：后续每次重试只补建还没成功的 j，绝不重复派生已成功的流。
      this.enqueueExternalSpawn(`plan-spawn-${planIndex}-${item.arrivalSeq}`, item.arrivalSeq, () => {
        const stillLeft = this.spawnPlanFlows(item, pendingOrdinals);
        pendingOrdinals.length = 0;
        pendingOrdinals.push(...stillLeft);
        return stillLeft.length === 0;
      });
    }
  }

  /** 按剩余 j 列表尝试创建 SpawnPlanItem 子执行流；返回仍未创建的 j 列表。 */
  // 批量尝试执行：逐个调用 trySpawnPlanOne 尝试创建 ordinals 中的子序号，收集所有失败的序号返回，供下一轮重试继续精准补齐。
  private spawnPlanFlows(item: SpawnPlanItem, ordinals: number[]): number[] {
    const left: number[] = [];
    for (const j of ordinals) {
      const ok = this.trySpawnPlanOne(item, j);
      if (!ok) left.push(j);
    }
    return left;
  }

  private trySpawnPlanOne(item: SpawnPlanItem, j: number): boolean {
    // 子流创建参数统一携带计划给定的 arrivalSeq、子序号 j 与计划持有时长，保证重试前后逻辑身份与随机种子完全一致。
    const opts = { arrivalSeq: item.arrivalSeq, spawnOrdinal: j, plannedHoldTicks: item.plannedHoldTicks };
    // 按派生种类分派：KLT 走 createKltInternal（4+2 页双栈）；KTHREAD 走 createKthreadInPid（仅 4 页内核栈）；二者只要建出非 null KSE 即算本序号完成。
    if (item.kind === 'KLT') {
      const kse = this.createKltInternal(item.pid, item.scriptFunc, opts);
      return kse !== null;
    }
    if (item.kind === 'KTHREAD') {
      const kse = this.createKthreadInPid(item.pid, item.scriptFunc);
      return kse !== null;
    }
    // 派生 LWP 载体：建载体 KSE 成功后把它登记到对应 lwpGroups 列表（去重）中，供后续 UCB 挑选绑定宿主；载体未建成则返回 false 等重试。
    if (item.kind === 'LWP') {
      const kse = this.createLwpCarrierInternal(item.pid, item.scriptFunc);
      if (!kse) return false;
      const key = this.world.lwpGroupKey(item.pid, item.carrierGroupTag);
      const list = this.world.lwpGroups.get(key) ?? [];
      if (!list.includes(kse.kseId)) list.push(kse.kseId);
      this.world.lwpGroups.set(key, list);
      return true;
    }
    // 派生用户级执行流：LWP_UCB 与 ULT 在宿主内模型均为 ULT（受 5 tick 子时间片轮转），FIBER 对应 FIBER；先解析宿主 kseId 再创建 UCB。
    if (item.kind === 'LWP_UCB' || item.kind === 'ULT' || item.kind === 'FIBER') {
      const model: 'ULT' | 'FIBER' = item.kind === 'FIBER' ? 'FIBER' : 'ULT';
      const carrierKseId = this.resolveCarrierForPlanItem(item, j);
      const ucb = this.createUcbInternal(item.pid, carrierKseId, model, item.scriptFunc, opts);
      return ucb !== null;
    }
    // 未知 kind 兜底视为已完成返回 true，避免无法识别的计划项永久卡住全局重试队首。
    return true;
  }

  private resolveCarrierForPlanItem(item: SpawnPlanItem, j: number): number {
    // UCB 宿主解析优先级：①显式 bindKseId 且该 KSE 存在 → 直接用；②指定 carrierGroupTag → 从对应 LWP 组按 j%组大小 取载体实现组内均匀散布；③回退进程主 KSE（kseIds[0]）。
    if (item.bindKseId !== undefined && this.threads.getKse(item.bindKseId)) return item.bindKseId;
    if (item.carrierGroupTag !== undefined) {
      const group = this.world.lwpGroups.get(this.world.lwpGroupKey(item.pid, item.carrierGroupTag)) ?? [];
      if (group.length > 0) return group[j % group.length]!;
    }
    const pcb = this.processes.get(item.pid);
    if (pcb && pcb.kseIds.length > 0) return pcb.kseIds[0]!;
    throw new Error(`进程 ${item.pid} 无可用载体 KSE`);
  }

  private flushInitialThreadsForPid(pid: number): void {
    // 延迟初始线程冲刷：把暂存在 pendingInitialThreads 中属于该 pid 的全部初始线程规格逐个落地执行，然后删除缓存键防止进程后续重建时重复创建。
    const specs = this.world.pendingInitialThreads.get(pid);
    if (!specs || specs.length === 0) return;
    for (const spec of specs) this.applyInitialThreadSpec(spec);
    this.world.pendingInitialThreads.delete(pid);
  }

  private applyInitialThreadSpec(spec: InitialThreadSpec): void {
    // 初始线程规格中 count 非法负数按 0 处理；下面分三类结构处理 LWP 载体、LWP_UCB 映射与其他独立执行流。
    const count = Math.max(0, spec.count);
    if (spec.kind === 'LWP') {
      const tag = spec.lwpGroupTag ?? spec.carrierGroupTag;
      const key = this.world.lwpGroupKey(spec.pid, tag);
      const list = this.world.lwpGroups.get(key) ?? [];
      this.world.lwpGroups.set(key, list);
      // LWP 载体组初始化：先建好组键对应的数组引用，循环创建 count 个 LWP 载体 KSE 并加入该组列表。
      for (let i = 0; i < count; i += 1) {
        const kse = this.createLwpCarrierInternal(spec.pid, spec.scriptFunc);
        if (kse) {
          if (!list.includes(kse.kseId)) list.push(kse.kseId);
        } else {
          // 栈不足进入全局 FIFO pendingSpawnQueue 等待重试
          // 若某个 LWP 载体因栈不足未建成，给它分配在线 arrivalSeq 并入全局派生重试队列；重试闭包捕获同一个 list 数组引用，建成后自动补进原载体组。
          const seq = this.nextOnlineArrivalSeq++;
          this.enqueueExternalSpawn(`init-lwp-${spec.pid}-${seq}`, seq, () => {
            const kse = this.createLwpCarrierInternal(spec.pid, spec.scriptFunc);
            if (!kse) return false;
            if (!list.includes(kse.kseId)) list.push(kse.kseId);
            return true;
          });
        }
      }
      return;
    }
    // LWP_UCB 规格处理：若对应 LWP 组还没有载体，先按 lwpCount（默认 4）创建一组 LWP 载体 KSE 作为承载池。
    if (spec.kind === 'LWP_UCB') {
      const tag = spec.carrierGroupTag ?? spec.lwpGroupTag;
      const key = this.world.lwpGroupKey(spec.pid, tag);
      let group = this.world.lwpGroups.get(key) ?? [];
      if (group.length === 0) {
        const n = Math.max(1, spec.lwpCount ?? 4);
        for (let i = 0; i < n; i += 1) {
          const carrier = this.createLwpCarrierInternal(spec.pid, spec.scriptFunc);
          if (carrier) group.push(carrier.kseId);
        }
        this.world.lwpGroups.set(key, group);
      }
      // 在已有 LWP 载体组上创建 count 个用户级 UCB：用 group[i % group.length] 轮转绑定到组内不同 LWP 载体，实现静态均匀二级映射；若池为空（栈全不够）则 break 退出循环。
      for (let i = 0; i < count; i += 1) {
        if (group.length === 0) break;
        const boundKseId = group[i % group.length]!;
        const ucb = this.createUcbInternal(spec.pid, boundKseId, 'ULT', spec.scriptFunc, {
          plannedHoldTicks: spec.plannedHoldTicks,
        });
        // 某个 UCB 因用户栈不足未建成时，入全局重试队列等待重试（闭包绑定已确定的 boundKseId 与计划持有参数），保证建成后仍落在预定载体上。
        if (!ucb) {
          const seq = this.pidArrivalSeq.get(spec.pid) ?? this.nextOnlineArrivalSeq++;
          this.enqueueExternalSpawn(`init-lwp-ucb-${spec.pid}-${i}-${this.currentTick}`, seq, () => {
            const created = this.createUcbInternal(spec.pid, boundKseId, 'ULT', spec.scriptFunc, {
              plannedHoldTicks: spec.plannedHoldTicks,
            });
            return created !== null;
          });
        }
      }
      return;
    }

    // 普通初始线程（KLT/KTHREAD/ULT/FIBER）逐个创建：若某个创建失败，把单个规格的创建闭包放入外部重试队列（不抛异常、不插队，等其他栈释放后按 20 tick 周期补齐）。
    for (let i = 0; i < count; i += 1) {
      const done = this.createInitialThreadOne(spec);
      if (!done) {
        // 栈不足进入外部重试队列，不插队、不抛异常
        const seq = this.pidArrivalSeq.get(spec.pid) ?? this.nextOnlineArrivalSeq++;
        if (!this.pidArrivalSeq.has(spec.pid)) this.pidArrivalSeq.set(spec.pid, seq);
        let retryDone = false;
        this.enqueueExternalSpawn(`init-${spec.kind}-${spec.pid}-${i}-${this.currentTick}`, seq, () => {
          if (retryDone) return true;
          if (!this.createInitialThreadOne(spec)) return false;
          retryDone = true;
          return true;
        });
      }
    }
  }

  // 单条初始线程落地辅助：KLT 走 KLT 内部创建、KTHREAD 走内核线程创建、其余（ULT/FIBER）先解析宿主 KSE 再按 FIBER 或 ULT 模型建 UCB，返回是否成功。
  private createInitialThreadOne(spec: InitialThreadSpec): boolean {
    if (spec.kind === 'KLT') {
      const kse = this.createKltInternal(spec.pid, spec.scriptFunc, { plannedHoldTicks: spec.plannedHoldTicks });
      return kse !== null;
    }
    if (spec.kind === 'KTHREAD') {
      return this.createKthreadInPid(spec.pid, spec.scriptFunc) !== null;
    }
    const carrierKseId = this.resolveInitialUcbCarrier(spec);
    const model = spec.kind === 'FIBER' ? 'FIBER' : 'ULT';
    const ucb = this.createUcbInternal(spec.pid, carrierKseId, model, spec.scriptFunc, {
      plannedHoldTicks: spec.plannedHoldTicks,
    });
    return ucb !== null;
  }

  private resolveInitialUcbCarrier(spec: InitialThreadSpec): number {
    // 初始 UCB 宿主解析：指定了 carrierGroupTag 时优先取该 LWP 组的第一个载体（group[0]），未指定或组空则回退进程主 KSE（kseIds[0]），两者皆无抛错。
    if (spec.carrierGroupTag) {
      const group = this.world.lwpGroups.get(this.world.lwpGroupKey(spec.pid, spec.carrierGroupTag)) ?? [];
      if (group.length > 0) return group[0]!;
    }
    const pcb = this.processes.get(spec.pid);
    if (pcb && pcb.kseIds.length > 0) return pcb.kseIds[0]!;
    throw new Error(`初始线程进程 ${spec.pid} 不存在或无 KSE`);
  }

  // ---------------------------------------------------------------------------
  // 世界层单次逻辑分配桥与外部派生重试
  // ---------------------------------------------------------------------------

  private execWorldLogicalAlloc(task: WorldAllocTask, isFirstAttempt: boolean): void {
    const { batch, item } = task;
    // 进入世界层逻辑分配桥：设置 bridgeCallKey 为计划给定的逻辑任务序号、站点内第几次调用序号与参考时刻（emitTick），让 M 内部的寿命/上下文查询拿到脚本视角的真实身份而非通道宿主的。
    this.bridgeCallKey = {
      logicalTaskOrdinal: item.logicalTaskOrdinal,
      siteCallOrdinalInTask: item.siteCallOrdinalInTask,
      refTick: batch.emitTick,
    };
    let outcome: AllocOutcome;
    try {
      // 调用 M.sysAlloc 分配 BUSINESS 业务块（channel=BUSINESS、allocSiteId 取批次站点）；finally 块保证无论分配成功或抛异常都立即清空 bridgeCallKey，防止污染后续普通分配的身份查询。
      outcome = this.memory.sysAlloc({
        pid: batch.pid,
        kseId: task.channelKseId,
        creatorUtid: null,
        sizeBytes: item.sizeBytes,
        isShared: false,
        isKernelOwned: false,
        isKernelStack: false,
        channel: 'BUSINESS',
        allocSiteId: batch.allocSiteId,
        anchor: null,
        tick: this.currentTick,
      // skipKseDebtCharge=true：世界桥同步代发的逻辑分配不在通道代表 KSE 上记系统调用内核债（通道 KSE 本身已脱离调度器运行）。
      }, { skipKseDebtCharge: true });
    } finally {
      this.bridgeCallKey = null;
    }

    // 记录批次首次尝试诊断时间戳：键为 `emitTick:channelTag:allocSiteId`，只记第一次（has 判断防覆盖），供测试精确断言“到达当刻已尝试分配”。
    if (isFirstAttempt) {
      const key = `${batch.emitTick}:${batch.channelTag}:${batch.allocSiteId}`;
      if (!this.worldFirstAttemptTicks.has(key)) {
        this.worldFirstAttemptTicks.set(key, this.currentTick);
      }
    }
    // 计算本次尝试序号：首次尝试为 0；每次重试前 retriesLeft 从 3 递减（3→2→1→0），因此三次重试的 attemptIndex 依次为 1、2、3，连同首次共 4 次机会。
    const attemptIndex = isFirstAttempt ? 0 : (3 - task.retriesLeft) + 1;
    // 把本次尝试时刻、是否成功与尝试序号推入 worldAllocTrace 供外部诊断对齐，随后进入成功或失败分支。
    this.worldAllocTrace.push({
      batchEmitTick: batch.emitTick, itemKey: item.itemKey, attemptTick: this.currentTick, ok: outcome.ok, attemptIndex,
    });

    if (outcome.ok) {
      const channelKse = this.threads.getKse(task.channelKseId);
      if (channelKse) {
        // 分配成功：以通道 KSE 的 `${pid}:${kseId}` 作为持有者标签（与通道宿主生命周期绑定），把 blockId 写入通道 KSE 的对应变量槽，并登记世界自然释放定时项（到期 tick = 当前 tick + 计划持有时长）。
        const holderTag = `${batch.pid}:${channelKse.kseId}`;
        channelKse.execContext.localVars.set(item.varName, outcome.blockId);
        this.naturalFree.scheduleWorld({
          blockId: outcome.blockId,
          holderTag,
          ctx: channelKse.execContext,
          varName: item.varName,
        }, this.currentTick + item.plannedHoldTicks);
      }
      // 宏观分配成功计数加 1（注意只在宏观任务最终成功时加一次，重试成功也仅加一次），标记 firstAttemptDone 并把任务加入 closedWorldTasks 关闭集使其退出在途表。
      this.mallocMacroSuccess += 1;
      task.firstAttemptDone = true;
      this.closedWorldTasks.add(task);
      return;
    }

    // 首次尝试失败但还有重试次数：retriesLeft 减 1，标记已完成过首次尝试，并把下次重试时刻设为当前 tick + 20（OOM 固定 20 tick 重试周期）。
    if (task.retriesLeft > 0) {
      task.retriesLeft -= 1;
      task.firstAttemptDone = true;
      task.nextAttemptTick = this.currentTick + 20;
    } else {
      // 首次 + 3 次重试共 4 次全部失败：唯一宏 OOM 记账点并移出重试表
      // 首次 + 3 次重试共 4 次全部失败：在唯一出口调用 M.recordMacroOomReject 记录一次宏观 OOM 拒绝（重试中的单次失败不记宏观 OOM），随后关闭该任务移出重试。
      this.memory.recordMacroOomReject(item.sizeBytes);
      task.firstAttemptDone = true;
      this.closedWorldTasks.add(task);
    }
  }

  private processRetries(tick: number): void {
    // 外部派生重试队列：每次只尝试队首，每 20 tick 一次，后续任务绝不插队
    // 外部派生重试队首调度规则（方案 §3.3 L322）：只查看队首，不到 nextRetryTick 不动；到期才调用 head.retry(tick) 尝试创建剩余子流。
    const head = this.spawnQueue.peekHead();
    if (head && tick >= head.nextRetryTick) {
      const done = head.retry(tick);
      // 只有队首 retry 返回 true（该派生项全部子流建成）才 popHead 放行后续任务；失败则 nextRetryTick 顺延 20 tick 并累加 spawnStarveRetryTicks+=20，严格禁止后项插队。
      if (done) this.spawnQueue.popHead();
      else {
        head.nextRetryTick = tick + 20;
        this.spawnStarveRetryTicks += 20;
      }
    }

    // 主 KSE 初始栈补挂重试（极小 totalFrames 夹具下后续有片可挂时自动补挂）
    // 主 KSE 初始栈补挂重试：用新数组收集仍需重试的项，避免边遍历原数组边删除导致漏项。
    const remainingAttach: StackAttachRetry[] = [];
    for (const item of this.stackAttachQueue) {
      if (tick < item.nextRetryTick) {
        remainingAttach.push(item);
        continue;
      }
      // 若 KSE 已不存在或已终止则直接丢弃该重试项（不再给死进程补栈）；否则分别补分缺失的内核栈与用户栈（仅补仍为 0 的项）。
      const kse = this.threads.getKse(item.kseId);
      if (!kse || kse.state === 'TERMINATED') continue;
      if (item.needKernel && kse.kernelStackBlockId === 0) {
        const id = this.sysAllocStack(kse, true, 4, null);
        if (id > 0) { kse.kernelStackBlockId = id; item.needKernel = false; }
      }
      if (item.needUser && kse.userStackBlockId === 0) {
        const id = this.sysAllocStack(kse, false, 2, null);
        if (id > 0) { kse.userStackBlockId = id; item.needUser = false; }
      }
      // 补挂后仍有缺栈的项把 nextRetryTick 顺延到 tick+20 并放回剩余列表；全部补齐的项自然不再入列（脱离重试队列）。
      if (item.needKernel || item.needUser) {
        item.nextRetryTick = tick + 20;
        remainingAttach.push(item);
      }
    }
    this.stackAttachQueue = remainingAttach;
  }

  private wakeSleepingEntities(tick: number): void {
    // 常规 SLEEP 定时唤醒：遍历活跃 KSE（TERMINATED 因 state 非 BLOCKED 原本也会跳过），跳过世界直驱、非 SLEEP 的项，只把到期 KSE 唤醒。
    for (const kse of this.threads.liveKses()) {
      if (kse.worldDriven || kse.state !== 'BLOCKED' || kse.blockReason !== 'SLEEP') continue;
      if (kse.blockUntilTick > 0 && kse.blockUntilTick !== -1 && kse.blockUntilTick <= tick) {
        this.scheduler.wake(kse);
      }
    }
    // UCB 级 SLEEP 唤醒：用户级 SLEEP（如 ULT 的 MALLOC 20 tick OOM 等待）只把 UCB 置回 READY 并清阻塞与连带标记，不需要唤醒或改动宿主 KSE 的调度状态。
    for (const ucb of this.threads.liveUcbs()) {
      if (ucb.state !== 'BLOCKED' || ucb.blockReason !== 'SLEEP') continue;
      if (ucb.blockUntilTick > 0 && ucb.blockUntilTick <= tick) {
        ucb.state = 'READY';
        ucb.blockReason = null;
        ucb.blockUntilTick = -1;
        ucb.carrierBlockedCascade = false;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 设备 IRQ / 后台守护 / 策略周期推进
  // ---------------------------------------------------------------------------

  private advanceDevicesAndPolicy(tick: number): void {
    // 驱动虚拟设备推进：stepDevices 内部已完成磁盘 IRQ1 的 DMA 解钉与页缓存置 ready，并把到期磁盘项与网络项分别作为 diskDone/netDone 返回。
    const { diskDone, netDone } = this.devices.stepDevices(tick);
    // 磁盘 IRQ1 唤醒收尾：每个完成的磁盘请求累加一次 interruptCount，并按 execTag 唤醒对应执行流、交付预期系统调用 IO_READ 与结果字节数 result。
    for (const done of diskDone) {
      this.interruptCount += 1;
      this.wakeByTag(done.req.execTag, 'IO_READ', done.result);
    }
    for (const event of netDone) {
      this.interruptCount += 1;
      // 网络 IRQ2 唤醒处理：先按 execTag 定位执行流（已不存在则跳过），取出其执行上下文的 pendingOp 校验——必须是正在阻塞的 SOCK 系统调用才处理，防止过期事件误唤醒。
      const target = this.resolveExecutionByTag(event.execTag);
      if (!target) continue;
      // 死流不物化连接：ACCEPT 等会创建真实 fd 与内核缓冲，必须在物化前过滤已终止的载体/UCB，避免给死流留下无主 fd 泄漏
      if (target.carrier.state === 'TERMINATED' || (target.ucb && target.ucb.state === 'TERMINATED')) continue;
      const ctx = target.ucb ? target.ucb.execContext : target.carrier.execContext;
      const op = ctx.pendingOp;
      if (!op || op.kind !== 'BLOCKING_SYSCALL' || op.syscallName !== 'SOCK') continue;
      let value = event.bytes;
      // 区分网络事件类型：RECV 交付字节数 bytes；ACCEPT 需先调 devices.materializeAcceptedConnection 真正建好内核缓冲与新连接 fd，把新建 fd（或失败 -11）作为唤醒结果 value。
      if (event.kind === 'ACCEPT') {
        value = this.devices.materializeAcceptedConnection(
          this.processes.get(event.pid)!, event.listenTarget, event.nonBlock, tick, event.kseId,
        );
      }
      // 通过统一 wakeByTag 把 value 写入 pendingResult 并把目标恢复为 READY（只写结果不推进 pc，pc 由后续 resumeBlockedCall 推进）。
      this.wakeByTag(event.execTag, 'SOCK', value);
    }

    // kflushd 由定时唤醒驱动，在获得 CPU 预算时执行 FLUSH_PAGE（见 runDaemonTick）
    // 策略周期推理
    // 调用策略引擎周期推理 policy.onTick：若返回建议整理（suggestCompact）且回收守护存在，则暂存整理目标分区与最大回收页数，并在 kreclaimd 处于 BLOCKED 时将其唤醒以便尽快执行。
    const advice = this.policy.onTick(tick);
    if (advice.suggestCompact && this.reclaimDaemonKseId !== null) {
      this.pendingCompactAdvice = { targetZone: advice.targetZone, maxReclaimPages: advice.maxReclaimPages };
      const daemon = this.threads.getKse(this.reclaimDaemonKseId);
      if (daemon && daemon.state !== 'TERMINATED' && daemon.state === 'BLOCKED') {
        this.scheduler.wake(daemon);
      }
    }
  }

  private runDaemonTick(kse: KSE): void {
    // 守护任务只在获得 CPU 执行机会时干活（runDaemonTick）：kflushd 刷回全部脏页并发 KERNEL_TASK(FLUSH_PAGE) 事件，随后重新睡 100 tick。
    if (kse.kseId === this.flushDaemonKseId) {
      this.devices.flushDirtyPages(this.currentTick);
      this.emitKernelEvent({ type: 'KERNEL_TASK', kseId: kse.kseId, action: 'FLUSH_PAGE', tick: this.currentTick });
      this.putDaemonBackToSleep(kse, 100);
      return;
    }
    // kreclaimd 被唤醒后取出并清空 pendingCompactAdvice：有建议则调 M.compact 执行内存整理（callerKseId 用守护自身，不走借用标志）；发 KERNEL_TASK(SCAN_RECLAIM) 事件后重新睡 50 tick。
    if (kse.kseId === this.reclaimDaemonKseId) {
      const advice = this.pendingCompactAdvice;
      this.pendingCompactAdvice = null;
      if (advice) {
        this.memory.compact(advice.targetZone, advice.maxReclaimPages, kse.kseId, false);
      }
      this.emitKernelEvent({ type: 'KERNEL_TASK', kseId: kse.kseId, action: 'SCAN_RECLAIM', tick: this.currentTick });
      this.putDaemonBackToSleep(kse, 50);
    }
  }

  private putDaemonBackToSleep(kse: KSE, durationTicks: number): void {
    // 守护完成一轮任务后回到 SLEEP 阻塞态：设好下次唤醒 tick、清 cpuId 并调 scheduler.removeFromCpu 立即释放当前核槽位。
    kse.state = 'BLOCKED';
    kse.blockReason = 'SLEEP';
    kse.blockUntilTick = this.currentTick + durationTicks;
    kse.cpuId = -1;
    this.scheduler.removeFromCpu(kse.kseId);
  }

  // ---------------------------------------------------------------------------
  // 阶段 3：两级调度与执行
  // ---------------------------------------------------------------------------

  private scheduleAndRun(tick: number): void {
    // 阶段 3 开始：取出全部未终止 KSE 交第一级调度器做选核与抢占判定（调度器对 TERMINATED 只做冗余清核，排除死实体不改变调度结果且避免随历史线程数线性退化）。
    const kses = this.threads.liveKses();
    const { selected, switchedIn } = this.scheduler.scheduleDetailed(kses);
    // 切换内核债务规则（方案 §3.2.3）：只有真实发生上下文切换切入的 KSE 才计 +3 tick 切换债——同时加 kse.kernelDebtTicks 与全局 kernelGlobalDebtTotal；主动 yield 免计切换因此不在 switchedIn 中。
    for (const kse of switchedIn) {
      kse.kernelDebtTicks += 3;
      this.kernelGlobalDebtTotal += 3;
    }

    let busySlots = 0;
    for (const kse of selected) {
      // 遍历被选中的核槽位时二次守卫：非 RUNNING 或世界直驱 KSE 不消耗预算（双保险，正常调度器已排除）。
      if (kse.state !== 'RUNNING' || kse.worldDriven) continue;
      const pcb = this.processes.get(kse.pid);
      if (!pcb) continue;

      // ① 内核债务优先按 1:1 同步扣减 kernelDebtTicks 与 remainingQuantumTicks（不推进用户 pc）
      // 内核债务优先偿还（1:1 同步扣减）：KSE 身上有 kernelDebtTicks 时本 tick 只还内核债——kernelDebtTicks-1 与 remainingQuantumTicks-1 同步扣、CPU 占用与窗口 CPU 统计照记，但绝不推进用户 pc。
      if (kse.kernelDebtTicks > 0) {
        kse.kernelDebtTicks -= 1;
        kse.remainingQuantumTicks -= 1;
        pcb.cpuTimeUsedTicks += 1;
        this.winCpuByPid.set(pcb.pid, (this.winCpuByPid.get(pcb.pid) ?? 0) + 1);
        busySlots += 1;
        // 若还债过程中把时间片耗尽（remainingQuantumTicks<=0），立即把时间片轮转回就绪队尾，本 tick 不再执行用户指令。
        if (kse.remainingQuantumTicks <= 0) this.scheduler.requeueTail(kse);
        continue;
      }

      // ② 无债务：后台守护处理周期内核任务，普通载体执行用户代码或 UCB 预算
      // 无债务的普通分支：后台守护（kflushd/kreclaimd）执行一次内核周期任务后重新入睡（putDaemonBackToSleep 已处理离核），记 CPU 预算与忙槽位。
      if (kse.kseId === this.flushDaemonKseId || kse.kseId === this.reclaimDaemonKseId) {
        this.runDaemonTick(kse);
        pcb.cpuTimeUsedTicks += 1;
        this.winCpuByPid.set(pcb.pid, (this.winCpuByPid.get(pcb.pid) ?? 0) + 1);
        busySlots += 1;
        continue;
      }

      // 二级分派判定：ultDispatcherPid 非空说明该 KSE 承载 ULT/LWP_UCB/Fiber，走 runCarrierHostTick 做 UCB 轮转；否则走 runKseUserTick 直接跑 KSE 自己的执行上下文。
      if (kse.ultDispatcherPid !== null) {
        const used = this.runCarrierHostTick(kse, pcb);
        if (used) busySlots += 1;
      } else {
        const used = this.runKseUserTick(kse, pcb);
        if (used) busySlots += 1;
      }
    }

    // CPU 利用率统计：记录本 tick 实际干活的核槽位数到长度上限 20 的历史队列，计算窗口平均利用率千分比 = 忙槽位总和 * 1000 / (样本 tick 数 * cpuCount) 喂给 M（供内存策略感知 CPU 压力）。
    this.busyTicksHistory.push(busySlots);
    if (this.busyTicksHistory.length > 20) this.busyTicksHistory.shift();
    const windowCap = this.busyTicksHistory.length * Math.max(1, this.cfg.cpuCount);
    const busySum = this.busyTicksHistory.reduce((acc, v) => acc + v, 0);
    this.memory.setCpuBusyPermille(windowCap > 0 ? Math.floor(busySum * 1000 / windowCap) : 0);

    // 连带阻塞精确口径：因宿主被某 UCB 内核阻塞而每 tick 停滞的其他 READY 绑定 UCB 数
    // 连带阻塞精确口径统计（方案 §3.2.3）：找出“处于 BLOCKED 且 blockedOnBehalfOfUtid 非空（即正替某 UCB 承担内核阻塞）”的非世界直驱宿主。
    for (const carrier of kses) {
      if (carrier.state !== 'BLOCKED' || carrier.blockedOnBehalfOfUtid === null || carrier.worldDriven) continue;
      for (const ucb of this.threads.ucbsByCarrier(carrier.kseId)) {
        // 该宿主下除引发阻塞的 UCB 之外，其他仍处于 READY 状态却因宿主睡死而拿不到载体的 UCB 被标记 carrierBlockedCascade=true 并各累加 1 tick 连带停滞；其余 UCB 清 false。
        if (ucb.utid !== carrier.blockedOnBehalfOfUtid && ucb.state === 'READY') {
          ucb.carrierBlockedCascade = true;
          this.carrierBlockCascadeTicks += 1;
        } else {
          ucb.carrierBlockedCascade = false;
        }
      }
    }
    void tick;
  }

  private runCarrierHostTick(carrier: KSE, pcb: PCB): boolean {
    // 二级载体执行入口：先看绑定在该 KSE 上的存活 UCB；若一个非终止 UCB 都没有，纯空载体睡 20 tick 并离核（避免空转霸占总线），返回 false 表示未消耗用户预算。
    const boundUcbs = this.threads.ucbsByCarrier(carrier.kseId);
    if (boundUcbs.length === 0) {
      // 纯空载体无 UCB 可跑时短暂睡眠避免空转占用核
      carrier.state = 'BLOCKED';
      carrier.blockReason = 'SLEEP';
      carrier.blockUntilTick = this.currentTick + 20;
      carrier.cpuId = -1;
      this.scheduler.removeFromCpu(carrier.kseId);
      return false;
    }

    // 调用二级调度器 UltDispatcher.next 选出本 tick 在该载体上运行的 UCB（内部处理阻塞代理收尾优先、Fiber 不抢占与 5 tick 子时间片轮转）。
    const target = this.dispatcher.next(carrier, this.threads.liveUcbs());
    if (!target) {
      // 若没有可运行的 UCB（全部阻塞/睡眠），调用 putCarrierToSleepIfAllUcbAsleep 视情况让宿主一并入睡，本 tick 返回 false 不计用户执行预算。
      this.putCarrierToSleepIfAllUcbAsleep(carrier, boundUcbs);
      return false;
    }

    // 构造执行单元（宿主 KSE + 选中 UCB）并推进一个微步 stepExecution；执行完按 1 tick 累加宿主的子时间片已用量（noteBudgetConsumed）、扣宿主剩余时间片、记进程 CPU 时间。
    const exec: Execution = { carrier, ucb: target };
    const result = this.stepExecution(exec);
    this.dispatcher.noteBudgetConsumed(carrier, 1);
    carrier.remainingQuantumTicks -= 1;
    pcb.cpuTimeUsedTicks += 1;
    this.winCpuByPid.set(pcb.pid, (this.winCpuByPid.get(pcb.pid) ?? 0) + 1);

    // UCB 执行结果分流：TERMINATED → 完成数 +1、回收 UCB 栈与锁、刷新进程状态（宿主仍活着所以继续存活）；BLOCKED → 若宿主也被连带挂起则从调度器离核，否则检查是否全体 UCB 都睡了让宿主跟睡。
    if (result === 'TERMINATED') {
      this.completedTaskCount += 1;
      this.terminateUcbEntity(target);
      this.afterEntityTermination(pcb.pid);
    } else if (result === 'BLOCKED') {
      if (carrier.state === 'BLOCKED') {
        this.scheduler.removeFromCpu(carrier.kseId);
      } else {
        this.putCarrierToSleepIfAllUcbAsleep(carrier, boundUcbs);
      }
    // YIELDED（用户主动让出）：载体不强制离核睡眠，只检查宿主剩余内核时间片是否耗尽，耗尽才 requeueTail 交还第一级调度器；普通 ADVANCE 同样在宿主时间片耗尽时 requeueTail。
    } else if (result === 'YIELDED') {
      if (carrier.remainingQuantumTicks <= 0) this.scheduler.requeueTail(carrier);
    } else if (carrier.remainingQuantumTicks <= 0) {
      this.scheduler.requeueTail(carrier);
    }
    return true;
  }

  private putCarrierToSleepIfAllUcbAsleep(carrier: KSE, boundUcbs: readonly UCB[]): void {
    // 判断宿主是否该陪睡：先看存活 UCB 列表，若一个都不剩或至少有一个 READY 的 UCB 就立刻返回（宿主保持 READY/RUNNING 继续参与后续调度）。
    const live = boundUcbs.filter((u) => u.state !== 'TERMINATED');
    if (live.length === 0) return;
    if (live.some((u) => u.state === 'READY')) return;
    // 全部非终止 UCB 均阻塞：若全部是 SLEEP 则宿主睡到最近到期时刻；内核阻塞宿主已由 blockCarrier 处理
    // 若所有存活 UCB 都处于 SLEEP 且带有效到期时刻，则让宿主 KSE 也进入 SLEEP 并睡到“最近的唤醒时刻 minUntil”（取各 UCB blockUntilTick 最小值），这样最早醒的 UCB 到期时宿主刚好醒来载它跑。
    const sleeping = live.filter((u) => u.blockReason === 'SLEEP' && u.blockUntilTick > 0);
    if (sleeping.length === live.length) {
      const minUntil = sleeping.reduce((min, u) => Math.min(min, u.blockUntilTick), Number.MAX_SAFE_INTEGER);
      carrier.state = 'BLOCKED';
      carrier.blockReason = 'SLEEP';
      carrier.blockUntilTick = minUntil;
      carrier.cpuId = -1;
      this.scheduler.removeFromCpu(carrier.kseId);
    // 若非纯睡眠情况且宿主带有 blockedOnBehalfOfUtid 标记，且引发该代理阻塞的 UCB 仍处非 SLEEP 的内核阻塞，则让宿主保持对应的内核阻塞原因（如 DISK_IO/MUTEX_WAIT）与无限期阻塞直到事件唤醒。
    } else if (carrier.blockedOnBehalfOfUtid !== null) {
      const cause = this.threads.getUcb(carrier.blockedOnBehalfOfUtid);
      if (cause && cause.state === 'BLOCKED' && cause.blockReason !== 'SLEEP') {
        carrier.state = 'BLOCKED';
        carrier.blockReason = cause.blockReason;
        carrier.blockUntilTick = -1;
        carrier.cpuId = -1;
        this.scheduler.removeFromCpu(carrier.kseId);
      }
    }
  }

  private runKseUserTick(kse: KSE, pcb: PCB): boolean {
    // 纯 KSE 用户执行前先防空转：当前既无未完成的 pendingOp 又找不到 currentFunc 对应脚本时，让 KSE 睡眠 20 tick 并离核，避免无脚本空闲 KSE 占着核饿死其他任务。
    if (kse.execContext.pendingOp === null && !this.scripts.has(kse.execContext.currentFunc)) {
      // 无脚本可执行的空闲 KSE 定时休眠，避免空转饿死其它执行流
      kse.state = 'BLOCKED';
      kse.blockReason = 'SLEEP';
      kse.blockUntilTick = this.currentTick + 20;
      kse.cpuId = -1;
      this.scheduler.removeFromCpu(kse.kseId);
      return false;
    }
    // 直接以 KSE 本体作为执行单元推进一个微步，随后扣减剩余时间片、累加进程已用 CPU tick 与窗口 CPU 统计。
    const exec: Execution = { carrier: kse };
    const result = this.stepExecution(exec);
    kse.remainingQuantumTicks -= 1;
    pcb.cpuTimeUsedTicks += 1;
    this.winCpuByPid.set(pcb.pid, (this.winCpuByPid.get(pcb.pid) ?? 0) + 1);

    // 纯 KSE 结果分流：TERMINATED → 完成数加 1 并走 terminateKse 全套回收（含连带 UCB 与进程终结检查）；BLOCKED → 若 KSE 已置 BLOCKED 则从 CPU 槽位摘除。
    if (result === 'TERMINATED') {
      this.completedTaskCount += 1;
      this.terminateKse(kse.kseId);
    } else if (result === 'BLOCKED') {
      if (kse.state === 'BLOCKED') this.scheduler.removeFromCpu(kse.kseId);
    // YIELDED 时直接把 KSE requeueTail 回就绪队尾（scheduler.noteYield 已在 yieldContext 中置好免切换计数标记）；普通 ADVANCE 仅在剩余时间片耗尽时回队尾。
    } else if (result === 'YIELDED') {
      this.scheduler.requeueTail(kse);
    } else if (kse.remainingQuantumTicks <= 0) {
      this.scheduler.requeueTail(kse);
    }
    return true;
  }

  private stepExecution(exec: Execution): ExecutionStep {
    // 选择当前真正运行的执行上下文（有 UCB 用 UCB 的 execContext，否则用载体 KSE 的），后续取脚本、查 pendingOp 与推进 pc 都针对它。
    const ctx = exec.ucb ? exec.ucb.execContext : exec.carrier.execContext;
    // 执行前置状态机门禁：载体或目标 UCB 任一方已 TERMINATED 直接返回 TERMINATED；任一方处于 BLOCKED 直接返回 BLOCKED（已阻塞流绝不执行用户代码）。
    if (exec.carrier.state === 'TERMINATED' || (exec.ucb && exec.ucb.state === 'TERMINATED')) return 'TERMINATED';
    if (exec.carrier.state === 'BLOCKED' || (exec.ucb && exec.ucb.state === 'BLOCKED')) return 'BLOCKED';

    // 恢复收尾优先于取新指令：若上下文挂有 BLOCKING_SYSCALL 类型的 pendingOp，本微步不解释新指令，而是调 resumeBlockedCall 消费唤醒结果或现场弹队列。
    if (ctx.pendingOp?.kind === 'BLOCKING_SYSCALL') {
      const status = resumeBlockedCall(ctx, this.syscallContext(exec));
      // 双保险清除代理标记：resumeBlockedCall 在 ADVANCE 时已清过一次，这里再幂等确认一次（POP_Q 抢空返回 BLOCKED 时绝不进入此分支，代理标记继续保留）。
      if (status === 'ADVANCE' && exec.ucb && exec.carrier.blockedOnBehalfOfUtid === exec.ucb.utid) {
        exec.carrier.blockedOnBehalfOfUtid = null;
      }
      return status === 'ADVANCE' ? 'ADVANCE' : 'BLOCKED';
    }

    // 正常解释新指令前把当前执行单元存入 activeExec（保存旧的 prevExec 并在 finally 恢复），使 sleep/yield/syscall 等同步回调能通过 this.activeExec 精确找到当前执行流，支持嵌套调用。
    const prevExec = this.activeExec;
    this.activeExec = exec;
    try {
      // 委托解释器 Interpreter 在当前上下文上执行最多 1 条微指令并传入 execHost 桥（syscall/sleep/yield/touch/OOM 上报回调由 execHost 提供）。
      return this.interpreter.stepContext(ctx, 1, this.execHost);
    } finally {
      this.activeExec = prevExec;
    }
  }

  // ---------------------------------------------------------------------------
  // ExecHost 与 syscall 桥
  // ---------------------------------------------------------------------------

  private createExecHost(): ExecHost {
    return {
      // 构造解释器宿主接口对象：把解释器的系统调用、睡眠、主动让出、内存触碰与宏观 OOM 上报五类动作桥接到 Kernel 对应私有方法。
      syscall: (ctx, call) => this.handleSyscall(ctx, call),
      sleep: (ctx, ticks) => this.sleepContext(ctx, ticks),
      yieldUser: (ctx) => this.yieldContext(ctx),
      // touch 回调：若块号有效（>0）则调用 M.touchBlock 刷新该块的最近访问时间戳（供寿命画像与 LRU 判断“仍在被使用”）。
      touch: (blockId) => {
        if (blockId > 0) this.memory.touchBlock(blockId, this.currentTick);
      },
      // reportMacroOomReject 回调：解释器判定一次 MALLOC 宏彻底失败时通知 M 记录宏观 OOM 拒绝字节数。
      reportMacroOomReject: (sizeBytes) => {
        this.memory.recordMacroOomReject(sizeBytes);
      },
    };
  }

  private handleSyscall(ctx: ExecContext, call: SyscallInstr): SyscallStepStatus {
    // 进入系统调用桥：保存并设置 activeSyscallCtx（供 M 内部分配时反查当前脚本调用序号与参考 tick）；finally 中恢复旧值与 activeExec，保证异常安全与嵌套调用栈还原。
    const prevCtx = this.activeSyscallCtx;
    const prevExec = this.activeExec;
    this.activeSyscallCtx = ctx;

    try {
      // MALLOC 单独走 handleMallocSyscall：因为它涉及 MALLOC_RETRY 重试状态、寿命学习参考时刻与宏观准入分母，逻辑不同于普通设备/同步调用。
      if (call.op === 'MALLOC') {
        return this.handleMallocSyscall(ctx, call);
      }
      // 非 MALLOC 系统调用：先解析发起调用的执行流（KSE 或 UCB，找不到则直接 ADVANCE 兜底）；从当前函数 pc 处指令的 siteTag（缺省 N1）拼出规范 allocSiteId。
      const exec = this.resolveExecutionForContext(ctx, prevExec);
      if (!exec) return 'ADVANCE';
      const loaded = this.scripts.get(ctx.currentFunc)?.[ctx.pc];
      const siteTag = loaded?.siteTag ?? 'N1';
      const allocSiteId = buildAllocSiteId(ctx.currentFunc, siteTag);
      // 构造完整的 SyscallContext（含内存、设备、同步表、pid、宿主、UCB、tag 与唤醒/加锁/派生回调）并调用 syscall.ts 的 executeInstruction 执行具体指令。
      return executeInstruction(ctx, call, this.syscallContext(exec, allocSiteId));
    } finally {
      this.activeSyscallCtx = prevCtx;
      this.activeExec = prevExec;
    }
  }

  private handleMallocSyscall(ctx: ExecContext, call: Extract<SyscallInstr, { op: 'MALLOC' }>): SyscallStepStatus {
    // 判断本次 MALLOC 是否为 OOM 后的重试进入：首次进入需要累加站点调用次数与宏观分配分母，重试进入绝不重复累加。
    const isRetry = ctx.pendingOp?.kind === 'MALLOC_RETRY';
    const exec = this.resolveExecutionForContext(ctx, this.activeExec);
    const pcb = exec ? this.processes.get(exec.carrier.pid) : undefined;
    // 解析归属 pid：优先取执行流所在进程的 pid；纯上下文测试未挂进程时从 logicalTaskOrdinal 整除 2^20（1048576）还原出 arrivalSeq 并钳制为正整数 pid。
    const pid = pcb ? pcb.pid : Math.max(1, Math.floor(ctx.logicalTaskOrdinal / 1048576) || 1);
    // 解析执行归属标识：记录实际发起分配的宿主 KSE 编号（无实体宿主时记 0）以及 UCB 的 creatorUtid，供 M 做按持有者追踪与回收。
    const carrierKseId = exec ? exec.carrier.kseId : 0;
    const creatorUtid = exec?.ucb ? exec.ucb.utid : null;

    // 首次进入 MALLOC 宏的固定现场：站点调用序号加 1（供寿命预测查“同站点第几次调用”），锁定 currentAllocRefTick 为当前 tick（后续重试期间不变），宏观分配总次数加 1。
    if (!isRetry) {
      // 首次进入普通 MALLOC 宏：站点计数 +1、参考 tick 固定、准入分母 +1
      const allocSiteId = buildAllocSiteId(ctx.currentFunc, this.scripts.get(ctx.currentFunc)?.[ctx.pc]?.siteTag ?? 'N1');
      ctx.siteCallCounts.set(allocSiteId, (ctx.siteCallCounts.get(allocSiteId) ?? 0) + 1);
      // 兼容测试按完整站点键查询（同时写入裸 siteTag 视图可选，此处以 allocSiteId 规范键）
      ctx.currentAllocRefTick = this.currentTick;
      this.mallocMacroTotal += 1;
    }

    // 拼装本次分配的站点规范键（函数名@siteTag，缺 siteTag 时用 N1）并发起底层 sysAlloc（channel=BUSINESS，透传 call.shared 共享标志）。
    const allocSiteId = buildAllocSiteId(ctx.currentFunc, this.scripts.get(ctx.currentFunc)?.[ctx.pc]?.siteTag ?? 'N1');
    const outcome = this.memory.sysAlloc({
      pid,
      kseId: carrierKseId,
      creatorUtid,
      sizeBytes: call.size,
      isShared: call.shared ?? false,
      isKernelOwned: false,
      isKernelStack: false,
      channel: 'BUSINESS',
      allocSiteId,
      anchor: null,
      tick: this.currentTick,
    });

    // 底层 sysAlloc 失败（内存不足且回收仍不够）时返回 RETRY_OOM：不在此清 currentAllocRefTick，交由解释器写 MALLOC_RETRY pendingOp 并执行 20 tick 用户态睡眠。
    if (!outcome.ok) {
      // 首次失败保留 currentAllocRefTick，返回 RETRY_OOM 由解释器写 MALLOC_RETRY 并 sleep(20)
      return 'RETRY_OOM';
    }

    // 分配成功收尾：把块号写入调用指定的局部变量 saveAs 与 lastSyscallResult，清零 currentAllocRefTick 表示本次分配参考时刻周期结束，宏观成功数加 1 并返回 ADVANCE。
    ctx.localVars.set(call.saveAs, outcome.blockId);
    ctx.lastSyscallResult = outcome.blockId;
    ctx.currentAllocRefTick = 0;
    this.mallocMacroSuccess += 1;
    return 'ADVANCE';
  }

  private resolveExecutionForContext(ctx: ExecContext, preferred: Execution | null): Execution | null {
    // 由 ExecContext 反查执行单元：先核对首选的 activeExec 其执行上下文是否就是目标 ctx（命中则 O(1) 返回）；不命中再依次遍历 UCB 表与 KSE 表找引用相等的上下文。
    if (preferred) {
      const execCtx = preferred.ucb ? preferred.ucb.execContext : preferred.carrier.execContext;
      if (execCtx === ctx) return preferred;
    }
    for (const ucb of this.threads.allUcbs()) {
      // UCB 命中时用 ucb.boundKseId 找到其绑定宿主 KSE 一起返回（因为后续阻塞、锁与预算操作都需要同时访问 UCB 与宿主 KSE）。
      if (ucb.execContext === ctx) {
        const carrier = this.threads.getKse(ucb.boundKseId);
        if (carrier) return { carrier, ucb };
      }
    }
    for (const kse of this.threads.allKses()) {
      if (kse.execContext === ctx) return { carrier: kse };
    }
    return null;
  }

  private sleepContext(ctx: ExecContext, ticks: number): void {
    // sleepContext 先反查执行单元并定位，定位不到直接返回；睡眠时长钳制至少为 1 tick（duration = max(1, ticks)），到期时刻为当前 tick + duration。
    const exec = this.resolveExecutionForContext(ctx, this.activeExec);
    if (!exec) return;
    const duration = Math.max(1, ticks);
    // UCB 用户级 SLEEP（含 ULT 内 MALLOC OOM 的 20 tick 等待）：只把 UCB 自身置 BLOCKED/SLEEP 并设到期 tick，宿主 KSE 保持可调度——这样同宿主的其它 READY UCB 仍能继续在核上跑。
    if (exec.ucb) {
      // 用户级 SLEEP（含 ULT MALLOC 的 20 tick OOM 睡眠）只挂 UCB，宿主仍可调度其它 UCB
      exec.ucb.state = 'BLOCKED';
      exec.ucb.blockReason = 'SLEEP';
      exec.ucb.blockUntilTick = this.currentTick + duration;
      return;
    }
    // 纯 KSE 的 SLEEP（含 KLT 的 OOM 睡眠）：直接把 KSE 置 BLOCKED/SLEEP、设 blockUntilTick、cpuId=-1 并从第一级调度器摘除 CPU 槽位。
    exec.carrier.state = 'BLOCKED';
    exec.carrier.blockReason = 'SLEEP';
    exec.carrier.blockUntilTick = this.currentTick + duration;
    exec.carrier.cpuId = -1;
    this.scheduler.removeFromCpu(exec.carrier.kseId);
  }

  private yieldContext(ctx: ExecContext): void {
    const exec = this.resolveExecutionForContext(ctx, this.activeExec);
    if (!exec) return;
    // 用户主动 YIELD 分流：UCB 调用 dispatcher.yieldUcb 让出当前载体内的执行位置（下一拍换同载体下一个就绪 UCB，不涉及内核 KSE 离核）。
    if (exec.ucb) {
      this.dispatcher.yieldUcb(exec.carrier, exec.ucb);
    } else {
      // 纯 KSE 用户主动 YIELD：调用 scheduler.noteYield 清零时间片并在当前核登记 yieldNoSwitchCpu 免计切换标记（紧接着换下一个 KSE 时不计上下文切换次数、不记 +3 切换债），同时把 kseId 记入 yieldedKseIds。
      this.scheduler.noteYield(exec.carrier);
      this.yieldedKseIds.add(exec.carrier.kseId);
    }
  }

  private syscallContext(exec: Execution, allocSiteId = ''): SyscallContext {
    const { carrier, ucb } = exec;
    // 构造 syscall.ts 所需的 SyscallContext：取出宿主所属 PCB，并统一执行流标签格式——UCB 为 `${pid}:u${utid}`，纯 KSE 为 `${pid}:${kseId}`（锁/信号量等待队列、唤醒定位全靠这个 tag 对齐）。
    const pcb = this.processes.get(carrier.pid)!;
    const tag = ucb ? `${carrier.pid}:u${ucb.utid}` : `${carrier.pid}:${carrier.kseId}`;
    const ctx = ucb ? ucb.execContext : carrier.execContext;
    return {
      memory: this.memory,
      devices: this.devices,
      sync: this.sync,
      tick: this.currentTick,
      pcb,
      carrier,
      ...(ucb ? { ucb } : {}),
      tag,
      allocSiteId,
      // emitSyscall 回调把每次系统调用封装为 SYSCALL 监控事件（携带 pid、宿主 kseId、系统调用名与是否非阻塞）送入统一事件总线。
      emitSyscall: (syscallName, nonBlock) => {
        this.emitKernelEvent({
          type: 'SYSCALL', pid: pcb.pid, carrierKseId: carrier.kseId, syscallName, nonBlock, tick: this.currentTick,
        });
      },
      // block 回调绑定当前执行单元做五态阻塞迁移；wake 回调绑定统一的 wakeByTag（按 tag 找目标、校验预期系统调用、写 pendingResult 并置 READY）。
      block: (reason) => this.blockExecution(exec, reason),
      wake: (targetTag, expected, result) => this.wakeByTag(targetTag, expected, result),
      // 锁所有权移交辅助回调（UNLOCK 移交时调用）：先按 targetTag 找到接收者，若目标已不存在或宿主已终止则直接返回，不做无效授予。
      grantLockToTag: (targetTag, mutexId) => {
        const target = this.resolveExecutionByTag(targetTag);
        if (!target || target.carrier.state === 'TERMINATED') return;
        // 按接收者粒度把 mutexId 加入对应持有集合（UCB 加 ucb.heldMutexIds，纯 KSE 加 carrier.heldMutexIds），并清掉宿主的 waitingMutexId 等待标记（因为马上会被唤醒）。
        if (target.ucb) {
          target.ucb.heldMutexIds.add(mutexId);
        } else {
          target.carrier.heldMutexIds.add(mutexId);
        }
        target.carrier.waitingMutexId = null;
      },
      // 钉页概率判定回调：读取当前生效的场景 pinUserBufPermille，按千分比区间 (readSeq % 1000) < permille 做确定性取模判断（permille<=0 时恒不钉，完全可复现）。
      shouldPinRead: (readSeq) => {
        const permille = this.currentPinUserBufPermille();
        return permille > 0 && (readSeq % 1000) < permille;
      },
      // 把当前生效的磁盘延迟倍率千分比、DMA 业务接收暂存缓冲获取器以及脚本内派生回调分别注入 SyscallContext，供 IO_READ 延迟计算与 SOCK/SPAWN 使用。
      getDiskLatencyPermille: () => this.currentDiskLatencyPermille(),
      getDmaUserBuf: () => this.getOrAllocDmaStagingBuffer(carrier, pcb),
      spawn: (call) => this.spawnFromScript(exec, ctx, call),
    };
  }

  private currentDiskLatencyPermille(): number {
    // 获取当前生效的场景计划（优先 world 桥内计划，回退 currentScenarioPlan）：未配置 diskModifiers 时磁盘延迟倍率默认 1000‰（即标准 1.0 倍）。
    const plan = this.world.plan ?? this.currentScenarioPlan;
    if (!plan || !plan.diskModifiers || plan.diskModifiers.length === 0) return 1000;
    // 遍历磁盘调制区间：当前 tick 落在 [fromTick, toTick) 半开区间内时返回该区间的 latencyMultiplierPermille；所有区间都不命中则回默认 1000‰。
    for (const m of plan.diskModifiers) {
      if (this.currentTick >= m.fromTick && this.currentTick < m.toTick) return m.latencyMultiplierPermille;
    }
    return 1000;
  }

  private currentPinUserBufPermille(): number {
    // 同理获取当前生效场景的钉页概率千分比：无 diskModifiers 配置时默认 0‰（默认不钉用户缓冲，走普通页缓存路径）。
    const plan = this.world.plan ?? this.currentScenarioPlan;
    if (!plan || !plan.diskModifiers || plan.diskModifiers.length === 0) return 0;
    // 查找当前 tick 所属的 [fromTick, toTick) 调制区间并返回其 pinUserBufPermille，超出所有时间段则回 0‰。
    for (const m of plan.diskModifiers) {
      if (this.currentTick >= m.fromTick && this.currentTick < m.toTick) return m.pinUserBufPermille;
    }
    return 0;
  }

  private getOrAllocDmaStagingBuffer(carrier: KSE, pcb: PCB): number {
    // 获取或创建宿主专用 DMA 业务暂存缓冲（1024B）：先查缓存块号并验证块仍存在、未释放且 channel 仍为 BUSINESS，有效才复用，防止复用已被释放或改作他用的块。
    const cached = this.dmaStagingByCarrier.get(carrier.kseId);
    if (cached !== undefined) {
      const block = this.memory.getBlock(cached);
      if (block && !block.freed && block.channel === 'BUSINESS') return cached;
    }
    // 缓存失效时通过 sysAlloc 申请 1024 字节业务块（channel=BUSINESS、allocSiteId=kernel_dma_staging@io_user_buf、不绑锚点、创建者 UCB 记 null）。
    const outcome = this.memory.sysAlloc({
      pid: pcb.pid,
      kseId: carrier.kseId,
      creatorUtid: null,
      sizeBytes: 1024,
      isShared: false,
      isKernelOwned: false,
      isKernelStack: false,
      channel: 'BUSINESS',
      allocSiteId: 'kernel_dma_staging@io_user_buf',
      anchor: null,
      tick: this.currentTick,
    });
    // 暂存缓冲分配失败返回 0（上层 pin 逻辑对 0 视为未钉住，按普通 IO 路径处理）；成功则记录到 dmaStagingByCarrier 缓存供该宿主后续复用。
    if (!outcome.ok) return 0;
    this.dmaStagingByCarrier.set(carrier.kseId, outcome.blockId);
    return outcome.blockId;
  }

  private spawnFromScript(
    exec: Execution, ctx: ExecContext,
    call: Extract<SyscallInstr, { op: 'SPAWN_KLT' | 'SPAWN_ULT' | 'SPAWN_FIBER' }>,
  ): SyscallStepStatus {
    // 脚本内 SPAWN 系统调用处理：发起者 pid 取其宿主 KSE 所属 pid；若当前已有 SPAWN_STACK_RETRY 类型的 pendingOp 说明是上次未派完的重试，沿用其剩余数 remaining。
    const pid = exec.carrier.pid;
    const pending = ctx.pendingOp?.kind === 'SPAWN_STACK_RETRY' ? ctx.pendingOp : null;
    // 首次进入时剩余待派生数取 max(1, call.count)；重试进入时直接取 pendingOp.remaining（不重置为原始 count，防止已派生的部分重复创建）。
    let remaining = pending ? pending.remaining : Math.max(1, call.count);
    let createdThisCall = 0;
    // 确定本次派生共用的 arrivalSeq（优先沿用进程既有首达序号并登记到 pidArrivalSeq），使重试前后派生出的执行流保持同一到达批次身份。
    const arrivalSeq = this.pidArrivalSeq.get(pid) ?? this.nextOnlineArrivalSeq++;
    if (!this.pidArrivalSeq.has(pid)) this.pidArrivalSeq.set(pid, arrivalSeq);

    // 循环创建直到剩余数清零或遇到资源不足：按指令类型分别建 KLT（新 KSE）或绑定在当前宿主 KSE 上的 ULT/FIBER UCB。
    while (remaining > 0) {
      let ok = false;
      if (call.op === 'SPAWN_KLT') {
        const kse = this.createKltInternal(pid, call.scriptFunc, { arrivalSeq });
        ok = kse !== null;
      } else if (call.op === 'SPAWN_ULT') {
        const ucb = this.createUcbInternal(pid, exec.carrier.kseId, 'ULT', call.scriptFunc, { arrivalSeq });
        ok = ucb !== null;
      } else {
        const ucb = this.createUcbInternal(pid, exec.carrier.kseId, 'FIBER', call.scriptFunc, { arrivalSeq });
        ok = ucb !== null;
      }
      // 某次创建因栈不足失败立即 break 跳出循环进入推迟逻辑；成功一次则 remaining-1、createdThisCall+1。
      if (!ok) break;
      remaining -= 1;
      createdThisCall += 1;
      // 单微步派生上限保护：一次系统调用处理最多派生 256 个执行流即停，防止超大 count 在单个 tick 内同步耗尽 CPU 造成事件循环假死。
      if (createdThisCall >= 256) break; // 单次微步最多派生上限保护
    }

    // 若全部派生完成（remaining===0）：若之前有 SPAWN_STACK_RETRY pendingOp 则清掉它，lastSyscallResult 记为本次实际新建数并返回 ADVANCE 正常推进。
    if (remaining === 0) {
      if (ctx.pendingOp?.kind === 'SPAWN_STACK_RETRY') ctx.pendingOp = null;
      ctx.lastSyscallResult = createdThisCall;
      return 'ADVANCE';
    }

    // 未派完时写入 SPAWN_STACK_RETRY pendingOp：复用旧 opSeq（无则递增 nextOpSeq）、累加 nextOrdinal 与剩余 remaining，并预存 resumePc=pc+1 以便后续恢复。
    ctx.pendingOp = {
      kind: 'SPAWN_STACK_RETRY',
      opSeq: pending?.opSeq ?? ++ctx.nextOpSeq,
      spawnKind: call.op === 'SPAWN_KLT' ? 'KLT' : 'ULT',
      request: {
        scriptFunc: call.scriptFunc,
        spawnKind: call.op === 'SPAWN_FIBER' ? 'FIBER' : call.op === 'SPAWN_ULT' ? 'ULT' : 'KLT',
      },
      nextOrdinal: (pending?.nextOrdinal ?? 0) + createdThisCall,
      remaining,
      resumePc: ctx.pc + 1,
    };
    // 栈不足推迟 20 tick（脚本级用户态睡眠，ULT 只挂 UCB），累加 spawnStarveRetryTicks
    // 栈不足推迟策略（方案 §3.3）：走脚本级用户态 SLEEP 20 tick（注意 ULT 只睡 UCB 不睡宿主 KSE，KLT 睡整个 KSE），并累加 spawnStarveRetryTicks+=20 统计派生饥饿时长，返回 BLOCKED。
    this.sleepContext(ctx, 20);
    this.spawnStarveRetryTicks += 20;
    return 'BLOCKED';
  }

  private blockExecution(exec: Execution, reason: BlockReason): void {
    // 统一内核阻塞入口 blockExecution（方案 §3.2.3 连带阻塞核心）：若发起者是 UCB（执行了阻塞型 LOCK/SEM_WAIT/IO_READ/SOCK/POP_Q），调 dispatcher.blockCarrier 同时挂起 UCB 与宿主 KSE。
    if (exec.ucb) {
      this.dispatcher.blockCarrier(exec.carrier, exec.ucb, reason);
      // 把连带挂起的宿主 KSE 从第一级调度器槽位和就绪队列移除，使其不再占用 CPU，同宿主其它 READY UCB 随之连带停滞。
      this.scheduler.removeFromCpu(exec.carrier.kseId);
    } else {
      // 纯 KSE 发起内核阻塞时只挂起 KSE 自身：置 BLOCKED、记录 blockReason、blockUntilTick=-1（只能由对应事件唤醒而非定时器）、cpuId=-1 并移出调度器。
      exec.carrier.state = 'BLOCKED';
      exec.carrier.blockReason = reason;
      exec.carrier.blockUntilTick = -1;
      exec.carrier.cpuId = -1;
      this.scheduler.removeFromCpu(exec.carrier.kseId);
    }
  }

  private resolveExecutionByTag(tag: string): Execution | undefined {
    // 按执行流标签 tag 反查执行单元：先解析冒号前的数字 pid（必须是安全整数），再解析冒号后部分——以 u 开头按 utid 查 UCB 并校验 ucb.pid 与 pid 一致，防止跨进程伪造标签。
    const idx = tag.indexOf(':');
    if (idx <= 0) return undefined;
    const pid = Number(tag.slice(0, idx));
    const rest = tag.slice(idx + 1);
    if (!Number.isSafeInteger(pid)) return undefined;
    if (rest.startsWith('u')) {
      const utid = Number(rest.slice(1));
      const ucb = this.threads.getUcb(utid);
      if (!ucb || ucb.pid !== pid) return undefined;
      // UCB 命中后通过其 boundKseId 找到绑定的宿主 KSE 一并返回；若 utid 不存在或宿主 KSE 已不在表中则返回 undefined。
      const carrier = this.threads.getKse(ucb.boundKseId);
      return carrier ? { carrier, ucb } : undefined;
    }
    // 不以 u 开头的 tag 按 KSE 编号解析：查到 KSE 且其 pid 与标签前缀 pid 一致才返回 { carrier }，否则返回 undefined。
    const kseId = Number(rest);
    const carrier = this.threads.getKse(kseId);
    if (!carrier || carrier.pid !== pid) return undefined;
    return { carrier };
  }

  private wakeByTag(
    tag: string, expected: Extract<NonNullable<PendingOp>, { kind: 'BLOCKING_SYSCALL' }>['syscallName'], result: number | null,
  ): void {
    // 统一唤醒函数 wakeByTag（方案 §3.5.1 铁律）：先按标签找目标，目标不存在或宿主/UCB 已 TERMINATED 直接忽略（死流不唤醒）。
    const target = this.resolveExecutionByTag(tag);
    if (!target) return;
    if (target.carrier.state === 'TERMINATED' || (target.ucb && target.ucb.state === 'TERMINATED')) return;
    const ctx = target.ucb ? target.ucb.execContext : target.carrier.execContext;
    const pending = ctx.pendingOp;
    // 唤醒配对校验：目标上下文当前必须有 BLOCKING_SYSCALL pendingOp 且其 syscallName 与预期唤醒来源 expected 完全一致（如 IRQ1 只能唤醒 IO_READ，UNLOCK 只能唤醒 LOCK），否则忽略防止误唤醒。
    if (!pending || pending.kind !== 'BLOCKING_SYSCALL' || pending.syscallName !== expected) return;
    // 唤醒只写结果不改现场：把交付值写入 pendingResult（POP_Q 传 null 因为结果要恢复时现场弹），绝不在这里修改 pc 或调用 resume。
    pending.pendingResult = result;

    // UCB 唤醒分支：调 dispatcher.wakeCarrier 把 UCB 与宿主都恢复为 READY（UCB 清阻塞字段，宿主保留 blockedOnBehalfOfUtid），并从调度器槽位移除后再次确保宿主 state=READY、清 waitingMutexId。
    if (target.ucb) {
      this.dispatcher.wakeCarrier(target.carrier, target.ucb);
      this.scheduler.removeFromCpu(target.carrier.kseId);
      target.carrier.state = 'READY';
      target.carrier.waitingMutexId = null;
    } else {
      // 纯 KSE 唤醒分支：先从调度器槽位清理残留再显式置 state=READY、清 blockReason、blockUntilTick=-1 与 waitingMutexId；下次调度时 enqueue 会把它放入就绪队列（此处刻意不动 remainingQuantumTicks，由原预算规则决定）。
      this.scheduler.removeFromCpu(target.carrier.kseId);
      target.carrier.state = 'READY';
      target.carrier.blockReason = null;
      target.carrier.blockUntilTick = -1;
      target.carrier.waitingMutexId = null;
    }
  }

  // ---------------------------------------------------------------------------
  // 指标、债务、状态派生与不变量
  // ---------------------------------------------------------------------------

  /** 测试与内核调试统一注入指定 KSE 的债务并同步总账（只加一次）。 */
  // 外部显式给指定 KSE 充内核债务的调试/测试接口：同步累加该 KSE 的 kernelDebtTicks 与全局债务总账 kernelGlobalDebtTotal 各一次（保证两账口径一致）。
  chargeKernelDebt(kseId: number, ticks: number): void {
    const kse = this.threads.getKse(kseId);
    if (kse) kse.kernelDebtTicks += ticks;
    this.kernelGlobalDebtTotal += ticks;
  }

  /** 仅在调用方已自行给 kse.kernelDebtTicks 加值时同步全局债务总账。 */
  // 仅同步全局债务总账的接口：专供调用方已经自行加过 kse.kernelDebtTicks 的场景使用，避免重复给单 KSE 加债。
  chargeGlobalDebt(ticks: number): void {
    this.kernelGlobalDebtTotal += ticks;
  }

  private queryCurrentOrdinals(siteId: string): { logicalTaskOrdinal: number; siteCallOrdinalInTask: number; refTick: number } | null {
    // 供 M 查询寿命模型所需的当前调用序号：若正处于世界分配桥内（bridgeCallKey 非空），直接返回计划给定的 (logicalTaskOrdinal, siteCallOrdinalInTask, refTick=emitTick)。
    if (this.bridgeCallKey !== null) return this.bridgeCallKey;
    // 非世界桥场景下读取当前活跃系统调用上下文 activeSyscallCtx（为空返回 null）：siteCallOrdinalInTask 取该站点已累计调用次数 siteCallCounts[siteId]，refTick 取锁定的 currentAllocRefTick（为 0 时回退当前 tick）。
    const ctx = this.activeSyscallCtx;
    if (!ctx) return null;
    return {
      logicalTaskOrdinal: ctx.logicalTaskOrdinal,
      siteCallOrdinalInTask: ctx.siteCallCounts.get(siteId) ?? 0,
      refTick: ctx.currentAllocRefTick || this.currentTick,
    };
  }

  private refreshPidStatesAndMutexes(pid: number): void {
    const pcb = this.processes.get(pid);
    if (!pcb) return;
    // 只遍历活跃 KSE/UCB 汇总持锁与非终止状态集合；deriveState 仅按优先级做存在性判定（includes 与 some 非终止），
    // 去重后的非终止状态数组与原含重复项数组判定结果严格一致。全终止时补单个 TERMINATED 占位，无子流时传空数组。
    pcb.mutexHeld.clear();
    const nonTermStates = new Set<KSE['state']>();
    for (const kse of this.threads.liveKsesByPid(pid)) {
      for (const m of kse.heldMutexIds) pcb.mutexHeld.add(m);
      nonTermStates.add(kse.state);
    }
    for (const ucb of this.threads.liveUcbsByPid(pid)) {
      for (const m of ucb.heldMutexIds) pcb.mutexHeld.add(m);
      nonTermStates.add(ucb.state);
    }
    const states: KSE['state'][] = nonTermStates.size > 0
      ? [...nonTermStates]
      : (this.threads.hasAnyKseOrUcbChild(pid) ? ['TERMINATED'] : []);
    this.processes.deriveState(pid, states, this.currentTick);
  }

  private finishTickBookkeeping(tick: number): void {
    let busySlotsSum = 0;
    // tick 收尾对账：遍历全部进程（按 pid 升序），分别收集非世界直驱的 KSE 列表与 UCB 列表作为状态派生依据。
    for (const pcb of this.processes.all()) {
      const kses = this.threads.liveKsesByPid(pcb.pid).filter((k) => !k.worldDriven);
      const ucbs = this.threads.liveUcbsByPid(pcb.pid);
      const nonTermStates = new Set<KSE['state']>();
      pcb.mutexHeld.clear();
      // 遍历本进程活跃非世界直驱 KSE：收集非终止状态集合与持锁，并累计 DISK_IO / NET_POLL 阻塞 tick（TERMINATED 本就全部跳过）。
      for (const kse of kses) {
        nonTermStates.add(kse.state);
        for (const m of kse.heldMutexIds) pcb.mutexHeld.add(m);
        if (kse.state === 'BLOCKED' && kse.blockReason === 'DISK_IO') {
          pcb.diskIoBlockTotalTicks += 1;
          this.winDiskByPid.set(pcb.pid, (this.winDiskByPid.get(pcb.pid) ?? 0) + 1);
        }
        if (kse.state === 'BLOCKED' && kse.blockReason === 'NET_POLL') {
          pcb.netBlockTotalTicks += 1;
          this.winNetByPid.set(pcb.pid, (this.winNetByPid.get(pcb.pid) ?? 0) + 1);
        }
      }
      // 遍历活跃 UCB 补充状态与持锁集合；非终止状态集合去重压缩后与 deriveState 优先级判定严格等价。
      for (const ucb of ucbs) {
        nonTermStates.add(ucb.state);
        for (const m of ucb.heldMutexIds) pcb.mutexHeld.add(m);
      }
      const states: KSE['state'][] = nonTermStates.size > 0
        ? [...nonTermStates]
        : (this.threads.hasNonWorldKseOrUcbChild(pcb.pid) ? ['TERMINATED'] : []);
      this.processes.deriveState(pcb.pid, states, tick);
      if (pcb.exitTick !== null) pcb.state = 'TERMINATED';

      // 实时截止期违约统计：100 tick 周期内前 80 tick 未跑满 30 tick 计一次违约
      const isRealtime = pcb.workloadHintForScenario === 'REALTIME';
      // 实时截止期违约判定（方案 §3.2/实时指标）：仅对场景负载画像为 REALTIME 的进程统计，规则为每 100 tick 周期内前 80 tick 必须跑满至少 30 tick CPU。
      if (isRealtime) {
        // 取出该进程的截止期窗口；首次统计或距窗口起点已满 100 tick 时先结算旧窗口：若旧窗口未记过违约且前 80 tick CPU 增量 <30，则进程与全局违约计数各加 1，随后开启以当前 tick 为起点的新窗口。
        let win = this.deadlineWindows.get(pcb.pid);
        if (!win || tick - win.startTick >= 100) {
          if (win && !win.missed && win.cpuIn80 < 30) {
            pcb.deadlineMissCount += 1;
            this.deadlineMissCount += 1;
          }
          win = { startTick: tick, cpuIn80: 0, missed: false };
          this.deadlineWindows.set(pcb.pid, win);
        }
        // 计算当前 tick 在窗口内的偏移 inWindow：在前 80 tick（inWindow<80）期间，只要本 tick 进程 CPU 增量大于 0 就给 win.cpuIn80 加 1（按“本 tick 有 CPU 使用”的布尔口径计数）。
        const inWindow = tick - win.startTick;
        const cpuUsed = this.winCpuByPid.get(pcb.pid) ?? 0;
        void inWindow;
        if (inWindow < 80) {
          win.cpuIn80 += cpuUsed > 0 ? 1 : 0;
        // 到达窗口第 80 tick 且尚未判违约时做即时检查：若 win.cpuIn80 仍 <30 则置 missed=true 并立即给进程与全局 deadlineMissCount 各加 1（每窗口至多记一次，missed 标志防重）。
        } else if (inWindow === 80 && !win.missed) {
          if (win.cpuIn80 < 30) {
            win.missed = true;
            pcb.deadlineMissCount += 1;
            this.deadlineMissCount += 1;
          }
        }
      }

      // 每 20 tick 汇总发送一次 SCHED_STAT 监控事件：仅当进程仍有活跃 KSE 或本窗口有过 CPU 使用时发送，携带 CPU 增量、磁盘/网络阻塞增量、20 tick 窗口宽度与活跃 KSE 数。
      if (tick % 20 === 0) {
        const activeKseCount = kses.length; // kses 已为实时过滤 TERMINATED 的非世界活跃列表
        if (activeKseCount > 0 || this.winCpuByPid.get(pcb.pid)) {
          this.emitKernelEvent({
            type: 'SCHED_STAT',
            pid: pcb.pid,
            cpuUsedDeltaTicks: this.winCpuByPid.get(pcb.pid) ?? 0,
            diskIoBlockedDeltaTicks: this.winDiskByPid.get(pcb.pid) ?? 0,
            netBlockedDeltaTicks: this.winNetByPid.get(pcb.pid) ?? 0,
            runQueueWaitTicks: 0,
            windowSpanTicks: 20,
            // activeKseCount 至少报 1（避免无活跃 KSE 但仍有窗口统计时接收方除零）；发送完把该进程的 CPU、磁盘阻塞、网络阻塞三个窗口增量计数器全部清零进入下一窗口。
            activeKseCount: Math.max(1, activeKseCount),
            tick,
          });
        }
        this.winCpuByPid.set(pcb.pid, 0);
        this.winDiskByPid.set(pcb.pid, 0);
        this.winNetByPid.set(pcb.pid, 0);
      }
    }

    // 调用 M.onTick 推进内存子系统自身的周期维护与采样；若开启了 samplePhaseTrace 则用 SITE_S6_BIZ 站点查询当前寿命分类与行为标签并追加到 phaseTrace 供曲线分析。
    this.memory.onTick(tick);
    if (this.cfg.samplePhaseTrace) {
      const estimate = this.policy.getEstimateForContext(SITE_S6_BIZ, false, false, tick);
      this.phaseTrace.push({ tick, lifeClass: estimate.lifeClass, behaviorTag: estimate.behaviorTag });
    }
  }

  getMetricsSnapshot(): MetricsSnapshot {
    const base = this.memory.getMetricsSnapshot();
    // 计算宏观分配准入率千分比：总宏观请求数为 0 时定义 1000‰（无请求视为无拒绝）；否则为 成功次数*1000/总次数 向下取整。
    const admissionRatePermille = this.mallocMacroTotal === 0
      ? 1000 : Math.floor(this.mallocMacroSuccess * 1000 / Math.max(1, this.mallocMacroTotal));
    // 统计仍处于 SPAWN_STACK_RETRY 挂起且剩余数 >0 的未终止 KSE 与 UCB 个数，与外部派生重试队列长度 spawnQueue.size 相加得到期末仍挂起的派生请求总数 spawnPendingAtEnd。
    let spawnStackRetries = 0;
    for (const kse of this.threads.liveKses()) {
      if (kse.execContext.pendingOp?.kind === 'SPAWN_STACK_RETRY'
          && kse.execContext.pendingOp.remaining > 0) spawnStackRetries += 1;
    }
    for (const ucb of this.threads.liveUcbs()) {
      if (ucb.execContext.pendingOp?.kind === 'SPAWN_STACK_RETRY'
          && ucb.execContext.pendingOp.remaining > 0) spawnStackRetries += 1;
    }
    // 汇总指标快照：在 M.getMetricsSnapshot() 基础上叠加时钟时长、准入率、完成执行流数、KSE 切换数（调度器口径）与 ULT 切换数（二级调度器口径）、内核债务总账、连带阻塞 tick、中断数与异常锁计数等。
    return {
      ...base,
      durationTicks: this.currentTick,
      admissionRatePermille,
      completedTaskCount: this.completedTaskCount,
      contextSwitchCount: this.scheduler.contextSwitchCount,
      ultSwitchCount: this.dispatcher.ultSwitchCount,
      kernelDebtTicksTotal: this.kernelGlobalDebtTotal,
      carrierBlockCascadeTicks: this.carrierBlockCascadeTicks,
      interruptCount: this.interruptCount,
      deadlineMissCount: this.deadlineMissCount,
      abnormalLockExitCount: this.sync.abnormalLockExitCount,
      invalidLockOpCount: this.sync.invalidLockOpCount,
      spawnStarveRetryTicks: this.spawnStarveRetryTicks,
      spawnPendingAtEnd: this.spawnQueue.size + spawnStackRetries,
    };
  }

  // 不变量校验入口直接委托给 M.verifyInvariants（物理帧、页表映射、Slab 与池一致性检查），verify() 强制用 deep 深度模式。
  verifyInvariants(mode: 'fast' | 'deep' = 'fast'): string[] {
    return this.memory.verifyInvariants(mode);
  }

  verify(): string[] {
    return this.memory.verifyInvariants('deep');
  }

  // 旧版兼容接口：把指定块按 plannedFreeTick 放入自然释放旧表，ownerTag 为原持有者标签；allocate() 则是 M.sysAlloc 的直接透传封装。
  scheduleNaturalFree(blockId: number, plannedFreeTick: number, ownerTag: string): void {
    this.naturalFree.schedule({ blockId, plannedFreeTick, ownerTag });
  }

  allocate(request: KernelAllocRequest): AllocOutcome {
    return this.memory.sysAlloc(request);
  }

  // ---------------------------------------------------------------------------
  // 场景、T1 夹具与配置热切换
  // ---------------------------------------------------------------------------

  loadScenario(scenarioId: ScenarioId, seed?: number): void {
    // 按场景 ID 装载：若指定了新种子则更新根种子，再用当前到达率/寿命滑块参数调用 buildScenarioPlan 生成确定性固定计划并交给 loadScenarioPlan。
    if (seed !== undefined) this.cfg.rootSeed = seed;
    this.cfg.scenarioId = scenarioId;
    const plan = buildScenarioPlan(scenarioId, this.cfg.rootSeed, {
      arrivalRatePermille: this.arrivalRatePermille,
      lifeRatioPermille: this.lifeRatioPermille,
    });
    this.loadScenarioPlan(plan);
  }

  loadScenarioPlan(plan: ScenarioPlan): void {
    // 装载完整场景计划：缓存计划与场景号、清空已关闭世界任务集合、重建内核全部子系统状态（重置时钟与线程），然后把计划装入世界桥索引。
    this.currentScenarioPlan = plan;
    this.cfg.scenarioId = plan.scenarioId;
    this.closedWorldTasks.clear();
    this.rebuildKernelState();
    this.world.loadPlan(plan);

    // t=0 初始进程立即创建、绑定世界通道、处理 initialThreads
    // 立即处理 t=0 的初始进程：尚未创建的立即创建并绑定世界通道（t>0 才创建的进程此处不预建，等其 createAtTick 到点再建，通道也在那时再绑）。
    for (const spec of this.world.processSpecsForTick(0)) {
      if (!this.processes.get(spec.pid)) this.createProcessFromSpec(spec);
      this.bindWorldChannelsForPid(spec.pid, plan.worldChannels);
    }
    // 防御：t=0 之外进程的通道不在 t=0 预建，等其 createAtTick 到达时绑定
    // 分发初始线程规格 initialThreads：所属进程在 t=0 已存在的立即落地创建；所属进程 createAtTick>0 尚未出生的先按 pid 分组暂存到 pendingByPid，再写入 world.pendingInitialThreads 等进程出生那天冲刷。
    const pendingByPid = new Map<number, InitialThreadSpec[]>();
    for (const spec of plan.initialThreads) {
      const procSpec = plan.processes.find((p) => p.pid === spec.pid);
      const createAt = procSpec?.createAtTick ?? 0;
      if (createAt === 0 || this.processes.get(spec.pid)) {
        this.applyInitialThreadSpec(spec);
      } else {
        const list = pendingByPid.get(spec.pid) ?? [];
        list.push(spec);
        pendingByPid.set(spec.pid, list);
      }
    }
    for (const [pid, list] of pendingByPid.entries()) {
      this.world.pendingInitialThreads.set(pid, list);
    }

    // t=0 到期的 spawnPlan 立即投递；t=0 的批次在 load 时精确投递并把 0 记入已处理索引
    // 立即投递 t=0 到期的 spawnPlan 派生项（记录 processedSpawnIndices 防后续重复派生）；若 t=0 还有批次到达计划则调用 deliverBatchesAtTickZero 当场做首次尝试。
    for (const { item, index } of this.world.spawnsForTick(0)) {
      if (this.world.processedSpawnIndices.has(index)) continue;
      this.world.processedSpawnIndices.add(index);
      this.deliverSpawnPlanItem(item, index);
    }
    const batchIndicesAtZero = this.world.batchesForTick(0);
    if (batchIndicesAtZero.length > 0) {
      this.deliverBatchesAtTickZero(plan, batchIndicesAtZero);
    }
    // 计划装载完毕后在 tick=0 做一次收尾对账：派生所有初始 PCB 的五态、汇总 mutexHeld 并触发 M.onTick(0)，使装载刚完成时快照状态就完全自洽。
    this.finishTickBookkeeping(0);
  }

  private deliverBatchesAtTickZero(plan: ScenarioPlan, batchIndices: readonly number[]): void {
    const newTasks: WorldAllocTask[] = [];
    // t=0 批次投递与主循环 deliverScheduledWorldArrivals 同规则：按下标去重、解析通道代表 KSE、每个分配项计一次宏观分母并生成 retriesLeft=3、nextAttemptTick=0 的任务对象。
    for (const index of batchIndices) {
      if (this.world.processedBatchIndices.has(index)) continue;
      this.world.processedBatchIndices.add(index);
      const batch = plan.batchArrivalPlan[index];
      if (!batch) continue;
      const channelKse = this.resolveChannelKse(batch);
      for (const item of batch.items) {
        this.mallocMacroTotal += 1;
        newTasks.push({
          batch, item, channelKseId: channelKse.kseId,
          retriesLeft: 3, nextAttemptTick: 0, firstAttemptDone: false,
        });
      }
    }
    // 在 t=0 对所有新任务立即执行首次逻辑分配尝试（isFirstAttempt=true），保证 t=0 批次首次尝试精确发生在 tick=0 而不是等 step(1) 变 tick=1。
    for (const task of newTasks) this.execWorldLogicalAlloc(task, true);
    // 统一归入 pending 列表供后续 tick 重试（未关闭者）
    // 首次尝试后仍未关闭（仍需 20 tick 后重试）的任务若尚未在在途列表中则补入 world.worldAllocPending，确保后续 tick 能继续到期重试。
    for (const task of newTasks) {
      if (!this.closedWorldTasks.has(task) && !this.world.worldAllocPending.includes(task)) {
        this.world.worldAllocPending.push(task);
      }
    }
  }

  loadT1Fixture(model: 'KLT' | 'ULT' | 'LWP' | 'FIBER', lwpN?: number): void {
    // 裸夹具：不建后台守护栈以保证内核栈/用户栈物理片数严格为 64/4/16/4 与 32/32/32/0
    // 装载 T1 标准夹具（方案 T1 测试基线）：关闭后台守护线程，避免守护进程的内核栈物理帧污染 T1 严格要求的内核栈/用户栈帧数配比。
    this.cfg.backgroundDaemons = false;
    this.cfg.scenarioId = 'CUSTOM';
    this.userScripts.clear();
    this.closedWorldTasks.clear();
    this.rebuildKernelState();
    // 选择计划模板：LWP 模型且指定了非默认 4 的 lwpN 时用 buildLwpCountT1Plan 构造自定义 N 载体数计划，否则用标准 buildT1Plan；清空用户脚本与已关闭任务标记后重建内核。
    const plan: ScenarioPlan = model === 'LWP' && lwpN !== undefined && lwpN !== 4
      ? this.buildLwpCountT1Plan(lwpN) : buildT1Plan(model, this.cfg.rootSeed);
    this.currentScenarioPlan = plan;
    this.world.loadPlan(plan);
    // 在 T1 计划下先立即创建全部进程（processes 规格）并逐个落地 initialThreads，最后在 tick=0 做收尾状态派生（T1 批次不在此处走 deliverBatchesAtTickZero，因为 T1 由初始执行流脚本驱动）。
    for (const spec of plan.processes) {
      if (!this.processes.get(spec.pid)) this.createProcessFromSpec(spec);
    }
    for (const spec of plan.initialThreads) this.applyInitialThreadSpec(spec);
    this.finishTickBookkeeping(0);
  }

  private buildLwpCountT1Plan(lwpN: number): ScenarioPlan {
    // 构造指定 LWP 载体数的 T1 计划：把载体数钳制为至少 1 的整数，基于标准 LWP T1 计划修改派生项——把主 KSE 纳入 t1lwp 组，并额外派生 n-1 个 LWP 载体使总载体数恰为 n，再配 16 个 LWP_UCB。
    const n = Math.max(1, Math.floor(lwpN));
    const plan = buildT1Plan('LWP', this.cfg.rootSeed);
    plan.processes[0]!.includeMainInLwpGroupTag = 't1lwp';
    plan.initialThreads = [
      { kind: 'LWP', scriptFunc: 't1_work', count: Math.max(0, n - 1), pid: 9001, lwpGroupTag: 't1lwp' },
      { kind: 'LWP_UCB', scriptFunc: 't1_work', count: 16, pid: 9001, carrierGroupTag: 't1lwp' },
    ];
    return plan;
  }

  configure(opts: Partial<KernelInitOptions> & {
    policyGroup?: string; kConfig?: 2 | 3 | 5; schedulerAlgorithm?: 'RR' | 'PRIORITY';
    cpuCount?: number; scenarioId?: ScenarioId;
  }): void {
    // 配置热更新入口：先逐项把显式传入的策略组、kConfig、种子、时间片、帧数、守护开关、策略开关合并覆盖（policySwitches 采用与旧覆盖表浅合并），kConfig 同步做组名适配。
    if (opts.policyGroup !== undefined) this.cfg.policyGroup = opts.policyGroup;
    if (opts.kConfig !== undefined || opts.policyGroup !== undefined) {
      this.cfg.kConfig = normalizeKConfig(this.cfg.policyGroup, opts.kConfig ?? this.cfg.kConfig);
    }
    if (opts.rootSeed !== undefined) this.cfg.rootSeed = opts.rootSeed;
    if (opts.quantumTicks !== undefined) this.cfg.quantumTicks = opts.quantumTicks;
    if (opts.totalFrames !== undefined) this.cfg.totalFrames = opts.totalFrames;
    if (opts.backgroundDaemons !== undefined) this.cfg.backgroundDaemons = opts.backgroundDaemons;
    if (opts.policySwitches !== undefined) {
      this.cfg.policySwitches = { ...(this.cfg.policySwitches ?? {}), ...opts.policySwitches };
    }
    if (opts.decideAllocationOverride !== undefined) this.decideAllocationOverrideOpt = opts.decideAllocationOverride;
    if (opts.cpuCount !== undefined) {
      this.cfg.cpuCount = Math.max(1, Math.floor(opts.cpuCount));
    }
    if (opts.schedulerAlgorithm !== undefined) {
      this.cfg.schedulerAlgorithm = opts.schedulerAlgorithm;
    }

    // 判断是否需要重建内存与全部运行时状态：只要涉及分区池组、配额档位、策略开关、总物理帧数、守护开关或分配决策覆写函数变化，就必须整体重建 M 与子系统；否则走轻量热更新。
    const needMemoryRebuild = opts.policyGroup !== undefined || opts.kConfig !== undefined
      || opts.policySwitches !== undefined || opts.totalFrames !== undefined
      || opts.backgroundDaemons !== undefined || opts.decideAllocationOverride !== undefined;
    // 轻量热更新路径：保留现有进程、内存块与执行流，只更新调度器的 cpuCount、调度算法与时间片 quantumTicks；若同时指定了不同 scenarioId 则装载新场景。
    if (!needMemoryRebuild) {
      this.scheduler.setCpuCount(this.cfg.cpuCount);
      this.scheduler.setAlgorithm(this.cfg.schedulerAlgorithm);
      this.scheduler.quantumTicks = this.cfg.quantumTicks;
      if (opts.scenarioId !== undefined && opts.scenarioId !== this.cfg.scenarioId) {
        this.loadScenario(opts.scenarioId, this.cfg.rootSeed);
      }
      return;
    }

    // 需要重建内存的路径：记住要恢复的场景计划（显式传新 scenarioId 则重建后按新 ID 装载；没传新 ID 但之前已有 currentScenarioPlan 则保留原计划对象重新装载），执行 rebuildKernelState 后重新同步调度器核数与算法。
    const scenarioIdToReload = opts.scenarioId ?? this.cfg.scenarioId;
    const planToReload = opts.scenarioId !== undefined ? null : this.currentScenarioPlan;
    if (opts.scenarioId !== undefined) this.cfg.scenarioId = opts.scenarioId;
    this.rebuildKernelState();
    this.scheduler.setCpuCount(this.cfg.cpuCount);
    this.scheduler.setAlgorithm(this.cfg.schedulerAlgorithm);
    if (planToReload) {
      this.loadScenarioPlan(planToReload);
    } else if (scenarioIdToReload) {
      this.loadScenario(scenarioIdToReload, this.cfg.rootSeed);
    }
  }

  setPolicyGroup(groupId: string, switchesOverride?: Partial<PolicySwitches>): void {
    // 设置策略组并可选覆盖开关表：同步按 G4_K2/G4_K5 预设调整 kConfig 并用 normalizeKConfig 归一化，最后走 rebuildPreservingScenario 重建但保留当前场景。
    this.cfg.policyGroup = groupId;
    this.cfg.policySwitches = switchesOverride ? { ...switchesOverride } : undefined;
    if (groupId === 'G4_K2') this.cfg.kConfig = 2;
    if (groupId === 'G4_K5') this.cfg.kConfig = 5;
    this.cfg.kConfig = normalizeKConfig(groupId, this.cfg.kConfig);
    this.rebuildPreservingScenario();
  }

  setKConfig(k: 2 | 3 | 5): void {
    // 单独热切换 kConfig（2/3/5 档）时同样通过 rebuildPreservingScenario 重建分区配置并保持当前场景计划重新加载。
    this.cfg.kConfig = k;
    this.rebuildPreservingScenario();
  }

  private rebuildPreservingScenario(): void {
    // 保留场景的重建辅助：先记住当前计划对象与场景 ID，执行 rebuildKernelState 与调度器参数恢复，再优先用原计划对象 loadScenarioPlan（保留自定义计划内容），无计划对象但有场景 ID 时按场景 ID 重建计划。
    const plan = this.currentScenarioPlan;
    const scenarioId = this.cfg.scenarioId;
    this.rebuildKernelState();
    this.scheduler.setCpuCount(this.cfg.cpuCount);
    this.scheduler.setAlgorithm(this.cfg.schedulerAlgorithm);
    this.scheduler.quantumTicks = this.cfg.quantumTicks;
    if (plan) this.loadScenarioPlan(plan);
    else if (scenarioId) this.loadScenario(scenarioId, this.cfg.rootSeed);
  }

  setSchedulerAlgorithm(a: 'RR' | 'PRIORITY'): void {
    // 单独热切换调度算法（RR/PRIORITY）：同步写配置与调度器实例并触发其重建就绪队列；setCpuCount 同理同步配置并更新调度器核槽位容量。
    this.cfg.schedulerAlgorithm = a;
    this.scheduler.setAlgorithm(a);
  }

  setCpuCount(n: number): void {
    this.cfg.cpuCount = Math.max(1, Math.floor(n));
    this.scheduler.setCpuCount(this.cfg.cpuCount);
  }

  getConfig(): {
    scenarioId: ScenarioId | undefined;
    rootSeed: number;
    policyGroup: string;
    kConfig: 2 | 3 | 5;
    cpuCount: number;
    schedulerAlgorithm: 'RR' | 'PRIORITY';
    quantumTicks: number;
    totalFrames: number;
    backgroundDaemons: boolean;
    switches: PolicySwitches;
  } {
    // 组装当前内核配置快照：返回新对象（含经 normalize 后的 kConfig、核数、算法、时间片、物理帧数、守护开关及 policy.getSwitches() 当前生效开关），调用方修改返回值不影响内核配置。
    const result: ReturnType<Kernel['getConfig']> = {
      rootSeed: this.cfg.rootSeed,
      policyGroup: this.cfg.policyGroup,
      kConfig: this.cfg.kConfig,
      cpuCount: this.cfg.cpuCount,
      schedulerAlgorithm: this.cfg.schedulerAlgorithm,
      quantumTicks: this.cfg.quantumTicks,
      totalFrames: this.cfg.totalFrames,
      backgroundDaemons: this.cfg.backgroundDaemons,
      switches: this.policy.getSwitches(),
      scenarioId: this.cfg.scenarioId,
    };
    return result;
  }

  reset(seed?: number): Kernel {
    // reset 重置内核：可指定新根种子；清空用户手工脚本与已关闭世界任务标记（与 rebuildKernelState 内默认行为区分），然后按是否缓存了自定义计划决定用 loadScenarioPlan 还是 loadScenario 恢复，最后返回 this 支持链式调用。
    if (seed !== undefined) this.cfg.rootSeed = seed;
    this.userScripts.clear();
    this.closedWorldTasks.clear();
    const plan = this.currentScenarioPlan;
    const scenarioId = this.cfg.scenarioId;
    this.rebuildKernelState();
    if (plan) this.loadScenarioPlan(plan);
    else if (scenarioId) this.loadScenario(scenarioId, this.cfg.rootSeed);
    return this;
  }

  runManualCompact(): CompactReport {
    // 手动触发全局内存整理：挑选第一个非世界直驱且未终止的 KSE 作为整理发起者 callerKseId（找不到则记 0），对全部区域 ALL 最多回收 16 页执行 M.compact。
    let callerKseId = 0;
    for (const kse of this.threads.liveKses()) {
      if (!kse.worldDriven) { callerKseId = kse.kseId; break; }
    }
    return this.memory.compact('ALL', 16, callerKseId, false);
  }

  // ---------------------------------------------------------------------------
  // 在线人工扰动与滑块
  // ---------------------------------------------------------------------------

  private findHostPidForInjection(): number {
    for (const pcb of this.processes.all()) {
      if (pcb.isKernelProcess || pcb.exitTick !== null || pcb.workloadHintForScenario) continue;
      // 为在线人工扰动寻找合适的挂载宿主进程：跳过内核进程、已退出进程以及带有预设场景负载画像的生产计划进程（避免扰动污染预生成场景统计），并要求主 KSE 存活且非世界直驱。
      const main = this.threads.getKse(pcb.kseIds[0] ?? -1);
      if (main && main.state !== 'TERMINATED' && !main.worldDriven) return pcb.pid;
    }
    return -1;
  }

  injectShortLifeBurst(): void {
    // 注入短寿突发（按钮动作）：优先复用现有合适宿主进程；找不到则分配新 pid（若撞上 >=900,000 的高段则改到 700,000 起探测空闲 pid）创建 BurstHost 宿主，随后派生 12 个 __burst_short 短寿 KLT。
    let hostPid = this.findHostPidForInjection();
    if (hostPid < 0) {
      hostPid = this.processes.allocatePid();
      if (hostPid >= 900_000) hostPid = 700_000 + this.threads.countAllKses();
      while (this.processes.get(hostPid)) hostPid += 1;
      this.createProcess('BurstHost', hostPid, 5, { mainScriptFunc: 'host_idle_loop' });
    }
    for (let i = 0; i < 12; i += 1) {
      this.spawnKlt(hostPid, '__burst_short');
    }
  }

  injectUnknownProgram(): number {
    // 注入未知寿命画像程序：从 9000+onlineBurstIndex 起探测不与现有进程及守护 pid 冲突的新 pid，创建跑 __unknown_prog 脚本且不预设负载画像（workloadKind 置 undefined）的 APP 进程，供寿命学习模块从零学习。
    let pid = 9000 + this.onlineBurstIndex;
    while (this.processes.get(pid) || pid === KFLUSH_PID || pid === KRECLAIM_PID) {
      this.onlineBurstIndex += 1;
      pid = 9000 + this.onlineBurstIndex;
    }
    this.onlineBurstIndex += 1;
    this.createProcess(`UnknownProgram_${pid}`, pid, 5, {
      role: 'APP', mainScriptFunc: '__unknown_prog', workloadKind: undefined,
    });
    return pid;
  }

  injectDiskHighLoad(): void {
    // 注入磁盘高负载：同样优先找合适宿主，找不到则在 750,000 段探测空闲 pid 建 IoBurstHost，随后派生 8 个 __disk_burst 高 IO KLT 制造磁盘 IRQ 与阻塞潮。
    let hostPid = this.findHostPidForInjection();
    if (hostPid < 0) {
      hostPid = 750_000 + this.onlineBurstIndex;
      this.onlineBurstIndex += 1;
      while (this.processes.get(hostPid)) hostPid += 1;
      this.createProcess('IoBurstHost', hostPid, 5, { mainScriptFunc: 'host_idle_loop' });
    }
    for (let i = 0; i < 8; i += 1) {
      this.spawnKlt(hostPid, '__disk_burst');
    }
  }

  setArrivalRateMultiplier(permille: number): void {
    // 在线激励滑块 setter：到达率千分比向下取整且允许为 0（0 表示暂停在线注入）；寿命比例千分比下限为 1 防止除零或无法配比。
    this.arrivalRatePermille = Math.max(0, Math.floor(permille));
  }

  setLifeRatioPermille(permille: number): void {
    this.lifeRatioPermille = Math.max(1, Math.floor(permille));
  }

  private injectOnlineArrival(tick: number): void {
    // 默认 1000 倍率绝不干扰预生成计划；只有用户拖动倍率滑块后才额外注入在线激励
    // 在线激励生成逻辑（仅用户拖动滑块后触发）：到达率 <=0 直接返回；按基准周期 200 tick 除以到达率倍率算出注入间隔 interval（下限 10 tick），距上次注入未满 interval 则跳过。
    if (this.arrivalRatePermille <= 0) return;
    const interval = Math.max(10, Math.round(200 * 1000 / this.arrivalRatePermille));
    if (tick - this.lastOnlineInjectTick < interval) return;
    this.lastOnlineInjectTick = tick;
    // 到点后寻找宿主进程，找不到则在 760,000+(burstIndex%50) 位置创建 OnlineHost（若该位置恰好已有进程则复用该 pid 段内已有壳）；记录本次注入 tick。
    let hostPid = this.findHostPidForInjection();
    if (hostPid < 0) {
      hostPid = 760_000 + (this.onlineBurstIndex % 50);
      if (!this.processes.get(hostPid)) {
        this.createProcess(`OnlineHost_${hostPid}`, hostPid, 5, { mainScriptFunc: 'host_idle_loop' });
      }
    }
    const seq = this.nextOnlineArrivalSeq++;
    // 按短寿比例千分比决定本次注入任务类型：把 lifeRatioPermille/10 映射到 0..100 的百进制阈值（例如 1000‰ 对应阈值 100 全为短寿），命中则选 __burst_short 否则选 s5_slow_task。
    const fast = (this.onlineBurstIndex++ % 100) < Math.min(100, Math.max(0, Math.round(this.lifeRatioPermille / 10)));
    // 携带新分配的自增在线 arrivalSeq 调用 spawnKlt 派生任务，并附带计划持有时长参数（短寿 120 tick、长任务 1800 tick）供脚本行为与寿命学习对照。
    const scriptFunc = fast ? '__burst_short' : 's5_slow_task';
    this.spawnKlt(hostPid, scriptFunc, { arrivalSeq: seq, plannedHoldTicks: fast ? 120 : 1800 });
  }

  getPhaseTrace(): Array<{ tick: number; lifeClass: string; behaviorTag: string }> {
    // 返回相位轨迹的逐项浅拷贝数组，避免外部修改元素字段污染内核内部记录。
    return this.phaseTrace.map((item) => ({ ...item }));
  }

  /** 世界层各批次首次尝试时刻诊断（供 S4/S6 精确到达对齐测试断言）。 */
  getWorldFirstAttemptTicks(): Array<{ emitTick: number; channelTag: string; firstAttemptTick: number }> {
    // 把内部以 `emitTick:channelTag:allocSiteId` 为键的首次尝试时刻表还原为结构化三元组数组（按冒号拆键），方便测试直接断言各批次首试 tick 与 emitTick 相等。
    return [...this.worldFirstAttemptTicks.entries()].map(([key, firstAttemptTick]) => {
      const parts = key.split(':');
      return { emitTick: Number(parts[0]), channelTag: parts[1] ?? '', firstAttemptTick };
    });
  }

  // 返回只读类型的世界层分配尝试明细数组（批次到达时刻、项键、尝试时刻、成败与第几次尝试），供外部诊断每次重试轨迹。
  getWorldAllocTrace(): ReadonlyArray<{
    batchEmitTick: number; itemKey: string; attemptTick: number; ok: boolean; attemptIndex: number;
  }> {
    return this.worldAllocTrace;
  }

  // ---------------------------------------------------------------------------
  // 快照
  // ---------------------------------------------------------------------------

  snapshot() {
    // 生成 UI 全量快照：汇总 M 的渲染快照与内核指标快照，并把累计 ALLOC/FREE 事件数回填到 metrics 的 allocCount/freeCount 字段。
    const render = this.memory.getRenderSnapshot();
    const metrics = this.getMetricsSnapshot() as MetricsSnapshot & { allocCount: number; freeCount: number };
    metrics.allocCount = this.allocEventCount;
    metrics.freeCount = this.freeEventCount;
    // 构造每个 CPU 核的槽位展示信息：找出当前 cpuId 等于该核号且处于 RUNNING 的 KSE；无占用显示 IDLE，有占用按世界直驱与否显示 WORLD 或 `${model}#${kseId}`。
    const cpuSlots: Array<{ cpuId: number; kseId: number | null; label: string }> = [];
    const liveKses = this.threads.liveKses();
    for (let cpuId = 0; cpuId < this.cfg.cpuCount; cpuId += 1) {
      const kse = liveKses.find((k) => k.cpuId === cpuId && k.state === 'RUNNING');
      cpuSlots.push({
        cpuId,
        kseId: kse ? kse.kseId : null,
        label: kse ? (kse.worldDriven ? 'WORLD' : `${kse.model}#${kse.kseId}`) : 'IDLE',
      });
    }
    // 返回完整快照对象：包含当前 tick、配置、全部 PCB/KSE/UCB 列表、融合渲染信息的内存块、指标、分区配置与汇总、CPU 槽位、最近 200 条决策日志、寿命上下文、画像统计与最近 200 条事件。
    return {
      tick: this.currentTick,
      config: this.getConfig(),
      processes: this.processes.all(),
      kses: this.threads.allKses(),
      ucbs: this.threads.allUcbs(),
      memory: {
        ...render,
        owner: this.memory.owner,
        freePoolFrames: this.memory.getFreePoolFrames(),
        tick: this.currentTick,
      },
      metrics,
      zoneConfigs: this.policy.getZonesConfig(),
      zoneSummaries: this.memory.getZoneSummaries(),
      cpuSlots,
      decisionLog: this.decisionLog.slice(-200).map((row) => ({ ...row })),
      lifeContexts: this.policy.getAllContextDebugInfos(this.currentTick),
      profiles: this.policy.getProfileStats(),
      recentEvents: this.uiEvents.slice(-200),
    };
  }

  getRenderExtras() {
    // 渲染附加数据接口：复用 snapshot() 的结果，只挑出前端侧栏与图表需要的八个视图字段返回，避免维护两套聚合逻辑导致数据不一致。
    const snap = this.snapshot();
    return {
      decisionLog: snap.decisionLog,
      lifeContexts: snap.lifeContexts,
      profiles: snap.profiles,
      cpuSlots: snap.cpuSlots,
      recentEvents: snap.recentEvents,
      zoneSummaries: snap.zoneSummaries,
      zoneConfigs: snap.zoneConfigs,
    };
  }
}

// 工厂导出函数：使用给定初始化参数（或空默认参数）实例化并返回一个新的 Kernel 对象，供测试与入口模块便捷创建实例。
export function createKernel(options: KernelInitOptions = {}): Kernel {
  return new Kernel(options);
}
