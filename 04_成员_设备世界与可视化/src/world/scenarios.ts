/** S1~S6、H-S1/H-S2、CUSTOM 与 T1 的纯数据场景计划生成器（设计 §7.4、§7.4.1、§8.1）。 */
import { hashText, mixLogicalSeed, mulberry32 } from '../../../01_组长_架构与内核/src/core/prng';
import type { ProcessRole, WorkloadKind } from '../../../01_组长_架构与内核/src/core/types';
import type {
  InitialProcessSpec, InitialThreadSpec, PlannedBatch, PlannedBatchItem,
  ScenarioId, ScenarioPlan, SpawnPlanItem,
} from './scenario_types';
import { computePlannedHoldTicks } from './planned_hold';
import {
  getAllTemplates, SITE_S2_FAST, SITE_S2_SLOW, SITE_S4_FAST, SITE_S4_SLOW,
  SITE_S5_FAST, SITE_S5_SLOW, SITE_S6_BIZ,
} from './templates';

// 场景统一默认时间跨度 20000 tick。
const DURATION_TICKS = 20000;
// 逻辑序号步长 2^20：把外部到达序号放大到百万级间隔，为任务内调用序号预留低位空间避免序号碰撞。
const ORDINAL_STRIDE = 1048576;

export interface ScenarioBuildOptions {
  // 到达率千分比：1000 表示 100% 保留计划派生项，500 表示确定性筛掉约一半。
  arrivalRatePermille?: number;
  // 寿命比例千分比：1000 表示原始持有期不变，2000 表示持有期整体乘 2。
  lifeRatioPermille?: number;
  // 可选目标对比总时长（tick）：省略或等于 20000 时严格保持契约基线不变；
  // 显式指定（如 40000 / 60000 / 100000）时按场景周期确定性裁剪或延拓，保证外部到达与世界批次序列表达一致且零序号碰撞。
  durationTicks?: number;
}

const SCENARIO_NAMES: Record<ScenarioId, string> = {
  S1: 'S1：全形态综合混合场景',
  S2: 'S2：同尺寸寿命交错场景',
  S3: 'S3：多线程全形态与跨线程共享场景',
  S4: 'S4：未知新负载冷启动寿命学习场景',
  S5: 'S5：流量洪峰、DMA 钉页与公共池保卫战场景',
  S6: 'S6：同代码路径寿命相位切换场景',
  'H-S1': 'H-S1：非均匀尺寸与时变混合寿命留出场景',
  'H-S2': 'H-S2：高共享比例与混合 I/O 留出场景',
  CUSTOM: '自定义场景',
};

export function getScenarioName(id: ScenarioId): string {
  // 查中文展示名；未收录时回退为 ID 字符串本身。
  return SCENARIO_NAMES[id] ?? id;
}

// 把 [0,1) 均匀小数 u 映射为闭区间 [lo, hi] 上的整数（hi-lo+1 保证右端点 hi 也能被抽中）。
function uniformInt(lo: number, hi: number, u: number): number {
  return lo + Math.floor(u * (hi - lo + 1));
}

// 构造指定场景的空骨架计划：填入默认时长与名称，7 个计划数组全部初始化为空数组，供各 buildXxx 按需填充。
function emptyPlan(id: ScenarioId): ScenarioPlan {
  return {
    scenarioId: id,
    name: getScenarioName(id),
    durationTicks: DURATION_TICKS,
    processes: [],
    initialThreads: [],
    spawnPlan: [],
    worldChannels: [],
    batchArrivalPlan: [],
    diskModifiers: [],
  };
}

// 创建场景级到达/寿命专用随机游标：种子混入场景名哈希与固定盐 0x51F15EED，不同场景之间流相互隔离。
function makeArrivalSource(rootSeed: number, scenarioId: string): () => number {
  // 初始状态先经一次 mulberry32 搅拌；整个生成器只依赖 rootSeed 与场景字符串，与策略组选择完全无关。
  let state = mulberry32(((rootSeed >>> 0) ^ hashText(scenarioId) ^ 0x51F15EED) >>> 0);
  return () => {
    // 每次调用先推进 32 位状态再除以 2^32 得到 [0,1) 浮点，保证同根种子下调用序列严格可复现。
    state = mulberry32(state);
    return state / 4294967296;
  };
}

function makePlanSizeSource(rootSeed: number): () => number {
  // 计划尺寸专用独立随机源，与 arrivalRng 完全隔离（§7.4.1）。
  // 用 mixLogicalSeed 混合盐常量 0x50524E5A 与流编号 17：尺寸抽样消耗多少次数都不会扰动到达/寿命随机流。
  let state = mixLogicalSeed(rootSeed, 0x50524E5A, 17);
  return () => {
    state = mulberry32(state);
    return state / 4294967296;
  };
}

function buildS1(rootSeed: number): ScenarioPlan {
  const plan = emptyPlan('S1');
  // S1 到达流专用随机源与外部派生计数器（从 0 起递增）。
  const nextArrival = makeArrivalSource(rootSeed, 'S1');
  let arrivalSeq = 0;
  // 负载类别到模板函数名的映射表（复用 templates.ts 中 7 个规范模板名）。
  const templateFor: Record<WorkloadKind, string> = {
    IO_HEAVY: 'wl_io_heavy', NET_SESSION: 'wl_net_session', CPU_HEAVY: 'wl_cpu_heavy',
    INTERACTIVE: 'wl_interactive', BATCH: 'wl_batch', DAEMON: 'wl_daemon', REALTIME: 'wl_realtime',
  };

  // 精确按 22/18/15/15/12/12/6 共 100 个初始执行流组织；按类别分宿主使优先级与角色匹配。
  // hosts 为该类别的宿主进程数（每个主 KSE 直接运行本类别主脚本，计入本类别执行流数）；priority 数值区分调度优先级档次。
  const groups: Array<{ kind: WorkloadKind; total: number; hosts: number; role: ProcessRole; priority: number }> = [
    { kind: 'DAEMON', total: 22, hosts: 3, role: 'DAEMON', priority: 5 },
    { kind: 'IO_HEAVY', total: 18, hosts: 3, role: 'APP', priority: 4 },
    { kind: 'NET_SESSION', total: 15, hosts: 5, role: 'APP', priority: 5 },
    { kind: 'CPU_HEAVY', total: 15, hosts: 5, role: 'APP', priority: 5 },
    { kind: 'INTERACTIVE', total: 12, hosts: 4, role: 'APP', priority: 1 },
    { kind: 'BATCH', total: 12, hosts: 4, role: 'APP', priority: 7 },
    { kind: 'REALTIME', total: 6, hosts: 2, role: 'APP', priority: 0 },
  ];

  // 宿主 PID 从 1101 开始连续分配：3+3+5+5+4+4+2=26 个宿主，恰覆盖 PID 1101..1126。
  let nextPid = 1101;
  for (const group of groups) {
    // 先创建本组全部宿主进程（主 KSE 直接运行本类别脚本，已占去 group.hosts 个执行流名额）。
    for (let h = 0; h < group.hosts; h += 1) {
      const pid = nextPid++;
      plan.processes.push({
        pid, programName: `S1_${group.kind}_${h}`, role: group.role,
        workloadKind: group.kind, priority: group.priority, mainScriptFunc: templateFor[group.kind],
      });
    }
    // 剩余执行流数 = 类别总额 - 已计入的宿主主 KSE 数，保证 hosts + restCount 恰好等于 group.total。
    const restCount = group.total - group.hosts;
    // 将本组剩余执行流轮流分配到本组宿主进程，避免跨类别进程属性混淆。
    const firstPid = nextPid - group.hosts;
    for (let i = 0; i < restCount; i += 1) {
      // 取模轮询本组宿主 PID，使额外线程均匀落在本组各进程内。
      const pid = firstPid + (i % group.hosts);
      // 默认 KLT；IO 密集按 1/3 ULT、1/3 Fiber、1/3 KLT 混合，网络会话按 1/2 ULT、1/2 KLT 混合，丰富承载模型形态。
      let kind: InitialThreadSpec['kind'] = 'KLT';
      if (group.kind === 'IO_HEAVY') kind = i % 3 === 0 ? 'ULT' : i % 3 === 1 ? 'FIBER' : 'KLT';
      else if (group.kind === 'NET_SESSION') kind = i % 2 === 0 ? 'ULT' : 'KLT';
      plan.initialThreads.push({ kind, scriptFunc: templateFor[group.kind], count: 1, pid });
    }
  }

  // 适度持续外部派生短寿命任务：每 100 tick 1 个有界持有任务，20000 tick 内规模可控。
  for (let t = 100; t < DURATION_TICKS; t += 100) {
    // 先抽一次游标：75% 概率选快寿命任务（s5_fast_task），25% 选慢寿命任务（s5_slow_task）。
    const fast = nextArrival() < 0.75;
    const item: SpawnPlanItem = {
      emitTick: t,
      arrivalSeq: arrivalSeq++,
      // 上一属性后置自增后 arrivalSeq 已加 1，此处取模仍在 0..25 内变化，映射到 1101..1126 的 26 个宿主之一。
      pid: 1101 + (arrivalSeq % 26),
      kind: 'KLT',
      scriptFunc: fast ? 's5_fast_task' : 's5_slow_task',
      count: 1,
    };
    // 再按快慢档各消耗一次游标抽均匀整数持有期（快档 60~150，慢档 2200~3600），写入预填字段供脚本 SLEEP -1 读取。
    item.plannedHoldTicks = fast
      ? uniformInt(60, 150, nextArrival())
      : uniformInt(2200, 3600, nextArrival());
    plan.spawnPlan.push(item);
  }
  return plan;
}

function buildS2(rootSeed: number): ScenarioPlan {
  const plan = emptyPlan('S2');
  // 两个纯空载宿主（101、102）运行 host_idle_loop，主 KSE 不产生业务 MALLOC，避免污染 S2 的两个目标分配站点。
  plan.processes = [
    { pid: 101, programName: 'S2_Host_A', role: 'APP', mainScriptFunc: 'host_idle_loop' },
    { pid: 102, programName: 'S2_Host_B', role: 'APP', mainScriptFunc: 'host_idle_loop' },
  ];
  let arrivalSeq = 0;
  // 共 2000 个派生批次：emitTick 为 10、20…20000，严格等间隔 10 tick 到达。
  for (let batchIndex = 0; batchIndex < 2000; batchIndex += 1) {
    const emitTick = 10 * (batchIndex + 1);
    // 奇偶批次交替落到宿主 A（101）与宿主 B（102），使两进程负载完全对称。
    const pid = batchIndex % 2 === 0 ? 101 : 102;
    for (let slot = 0; slot < 4; slot += 1) {
      // 每批 4 个槽位中 slot=0 为慢寿命任务，slot=1/2/3 为快寿命任务（固定 1:3 比例交错到达）。
      const slow = slot === 0;
      // 两个脚本都使用 -3 尺寸编码抽相同的三档尺寸池，保证“同尺寸分布、不同寿命”的实验前提。
      const scriptFunc = slow ? 'slow_session_work' : 'fast_parse_loop';
      const site = slow ? SITE_S2_SLOW : SITE_S2_FAST;
      const seq = arrivalSeq++;
      // 逻辑任务序号按 2^20 步长放大，保证任意两个任务的序号间隔远大于任务内序号。
      const logicalTaskOrdinal = seq * ORDINAL_STRIDE;
      plan.spawnPlan.push({
        emitTick,
        arrivalSeq: seq,
        pid,
        kind: 'KLT',
        scriptFunc,
        count: 1,
        // 纯函数预计算持有期（慢站点 2200~3800、快站点 60~140）：不消耗共享随机游标，对所有策略组严格同值。
        plannedHoldTicks: computePlannedHoldTicks(rootSeed, 'S2', emitTick, logicalTaskOrdinal, site, 0),
      });
    }
  }
  // 除上述 8000 个 KLT 派生（满足既有派生契约）外，附加波段交错式同尺寸业务批次（worldChannels + batchArrivalPlan）：
  // 每 1000 tick 出现 320 tick 高峰混合波段（12 轮“1 慢 + 9 快”交错到达，其余时段仅稳态 2 慢），三档尺寸 [512, 1024, 2048] 完全同分布。
  // 浪潮期间 G1/G2 把少量慢块混塞进大批快块页面，快浪 60~140 tick 释放后留下大量半满混合钉住页；
  // G4 按寿命档分离 Z_FAST/Z_SLOW 并在低水位整理，可显式拉开 H1（meanStrandedBytes / retained / perFreedBlock）差异。
  plan.worldChannels = [
    { pid: 101, channelTag: 'slow', role: 'main' },
    { pid: 102, channelTag: 'fast', role: 'main' },
  ];
  // 独立尺寸流（流编号 29）保证批次三档尺寸随机抽样不扰动 S1/S4/S5/H-S1/H-S2 的随机流。
  let sizeState = mixLogicalSeed(rootSeed, 0x50524E5A, 29);
  const nextWaveSize = (): number => {
    sizeState = mulberry32(sizeState);
    const sizes = [512, 1024, 2048] as const;
    return sizes[Math.floor((sizeState / 4294967296) * sizes.length)]!;
  };
  let worldOrdinal = 0;
  let slowCallOrdinal = 0;
  let fastCallOrdinal = 0;
  for (let emitTick = 20; emitTick < DURATION_TICKS; emitTick += 20) {
    const inWave = (emitTick % 1000) < 320;
    const rounds = inWave ? 12 : 2;
    const fastPerSlow = inWave ? 9 : 0;
    for (let r = 0; r < rounds; r += 1) {
      worldOrdinal += 1;
      const sOrd = slowCallOrdinal++;
      plan.batchArrivalPlan.push({
        emitTick,
        pid: 101,
        channelTag: 'slow',
        allocSiteId: SITE_S2_SLOW,
        items: [{
          itemKey: `${emitTick}:s:${r}`,
          logicalTaskOrdinal: -worldOrdinal,
          siteCallOrdinalInTask: sOrd,
          varName: `bs${r}`,
          sizeBytes: nextWaveSize(),
          plannedHoldTicks: computePlannedHoldTicks(rootSeed, 'S2', emitTick, -worldOrdinal, SITE_S2_SLOW, sOrd),
        }],
      });
      if (fastPerSlow > 0) {
        const fastItems: PlannedBatchItem[] = [];
        for (let i = 0; i < fastPerSlow; i += 1) {
          worldOrdinal += 1;
          const fOrd = fastCallOrdinal++;
          fastItems.push({
            itemKey: `${emitTick}:f:${r}:${i}`,
            logicalTaskOrdinal: -worldOrdinal,
            siteCallOrdinalInTask: fOrd,
            varName: `bf${i}`,
            sizeBytes: nextWaveSize(),
            plannedHoldTicks: computePlannedHoldTicks(rootSeed, 'S2', emitTick, -worldOrdinal, SITE_S2_FAST, fOrd),
          });
        }
        plan.batchArrivalPlan.push({
          emitTick,
          pid: 102,
          channelTag: 'fast',
          allocSiteId: SITE_S2_FAST,
          items: fastItems,
        });
      }
    }
  }
  return plan;
}

function buildS3(): ScenarioPlan {
  // S3 拓扑完全固定，不依赖随机种子，因此不需要 rootSeed 参数。
  const plan = emptyPlan('S3');
  plan.processes = [
    // 301 为主承载宿主（主 KSE 空载循环，给其他 ULT/UCB/Fiber 让出载体）；302 主 KSE 直接运行全局队列消费者脚本。
    { pid: 301, programName: 'S3_PipeAndUltHost', role: 'APP', priority: 4, mainScriptFunc: 'host_idle_loop' },
    { pid: 302, programName: 'S3_GlobalConsumerHost', role: 'APP', priority: 4, mainScriptFunc: 's3_consumer_global' },
  ];
  plan.initialThreads = [
    // ① pid 301 内 4 个 KLT 生产者（本地队列 + 跨进程 pipe_global 队列移交共享块）+ 4 个 KLT 本地消费者。
    { kind: 'KLT', scriptFunc: 's3_producer', count: 4, pid: 301 },
    { kind: 'KLT', scriptFunc: 's3_consumer_local', count: 4, pid: 301 },
    // ② 8 个 ULT（M:1 绑定进程主 KSE）。
    { kind: 'ULT', scriptFunc: 's3_ult_worker', count: 8, pid: 301 },
    // ③ 16 个 UCB 静态映射 4 个 LWP（M:N = 16:4）。
    // 4 个 LWP 载体通过共同 lwpGroupTag 's3_lwp' 成组；16 个 LWP_UCB 通过 carrierGroupTag 指向同一组完成静态映射。
    { kind: 'LWP', scriptFunc: 's3_ult_worker', count: 4, pid: 301, lwpGroupTag: 's3_lwp' },
    { kind: 'LWP_UCB', scriptFunc: 's3_ult_worker', count: 16, pid: 301, carrierGroupTag: 's3_lwp' },
    // ④ 32 个 Fiber 非阻塞包处理（不占独立物理栈块）。
    { kind: 'FIBER', scriptFunc: 's3_fiber_packet', count: 32, pid: 301 },
  ];
  // ⑤ kflushd 后台刷盘守护由内核 backgroundDaemons 默认创建，不重复声明。
  return plan;
}

function buildS4(rootSeed: number): ScenarioPlan {
  const plan = emptyPlan('S4');
  // 尺寸专用随机源：保证快慢两通道抽到的尺寸分布完全同分布（各 50% 512B / 50% 1024B）。
  const planSize = makePlanSizeSource(rootSeed);
  plan.processes = [
    // 背景服务 600 从 t=0 运行常规批处理模板；新程序 601 到 createAtTick=600 才创建，构造“全新未见程序”冷启动条件。
    { pid: 600, programName: 'S4_BackgroundService', role: 'APP', workloadKind: 'BATCH', mainScriptFunc: 'wl_batch' },
    { pid: 601, programName: 'S4_NewProgram', role: 'APP', workloadKind: 'BATCH', createAtTick: 600 },
  ];
  // S4 快慢双通道：fast 通道复用 601 主 KSE（role='main'），slow 通道额外绑定一个专用 KLT 载体（role='klt'）。
  // 内核会把这两个代表 KSE 标为世界驱动常驻实体（挂起不占 CPU），各自持有本通道在途块句柄；两条通道拥有各自的站点号与画像上下文，互不混学。
  plan.worldChannels = [
    { pid: 601, channelTag: 'fast', role: 'main' },
    { pid: 601, channelTag: 'slow', role: 'klt' },
  ];

  // 世界通道逻辑序号计数器：单调递增，取负后作为世界批次项的负序号序列。
  let worldOrdinal = 0;
  // 按“通道标签|站点号”记录该通道站点累计发出的分配项次数，作为站点调用序号的确定性计数器。
  const siteCallCounters = new Map<string, number>();
  const buildBatch = (
    emitTick: number, channelTag: string, allocSiteId: string, count: number, varPrefix: string,
  ): PlannedBatch => {
    const items: PlannedBatchItem[] = [];
    for (let indexInBatch = 0; indexInBatch < count; indexInBatch += 1) {
      // 先自增 worldOrdinal 再取负，得到严格递减的 -1、-2、-3…（负号与非负的外部到达序号区间天然隔离不碰撞）。
      worldOrdinal += 1;
      const counterKey = channelTag + '|' + allocSiteId;
      // 读取该通道站点已发出的项数作为本次调用序号，并把计数器加 1 写回。
      const siteCallOrdinalInTask = siteCallCounters.get(counterKey) ?? 0;
      siteCallCounters.set(counterKey, siteCallOrdinalInTask + 1);
      const logicalTaskOrdinal = -worldOrdinal;
      items.push({
        itemKey: `${emitTick}:${channelTag}:${indexInBatch}`,
        logicalTaskOrdinal,
        siteCallOrdinalInTask,
        // 句柄变量名前缀按通道区分（快通道 b0..b3，慢通道 s0..s1），进一步避免代表 KSE 变量表键重叠。
        varName: varPrefix + indexInBatch,
        // 尺寸从独立尺寸源 50/50 抽 512 或 1024：快/慢通道尺寸分布一致，唯一差异是寿命区间（50~90 vs 3500~4500）。
        sizeBytes: planSize() < 0.5 ? 512 : 1024,
        // 纯函数计算计划持有节拍数：同一 (rootSeed, 场景, emitTick, 序号, 站点) 在所有策略组下得到完全相同的值。
        plannedHoldTicks: computePlannedHoldTicks(rootSeed, 'S4', emitTick, logicalTaskOrdinal, allocSiteId, siteCallOrdinalInTask),
      });
    }
    return { emitTick, pid: 601, channelTag, allocSiteId, items };
  };

  // 从 tick 600 起每 20 tick 投递一轮，共 970 轮（600 .. 19980）：每轮快通道 4 项、慢通道 2 项。
  for (let k = 0; k < 970; k += 1) {
    const emitTick = 600 + 20 * k;
    plan.batchArrivalPlan.push(buildBatch(emitTick, 'fast', SITE_S4_FAST, 4, 'b'));
    plan.batchArrivalPlan.push(buildBatch(emitTick, 'slow', SITE_S4_SLOW, 2, 's'));
  }
  return plan;
}

function buildS5(rootSeed: number): ScenarioPlan {
  const plan = emptyPlan('S5');
  const nextArrival = makeArrivalSource(rootSeed, 'S5');
  let arrivalSeq = 0;
  // 4 个稳态服务进程（PID 401..404）：主 KSE 运行 s5_steady_work 持续制造基础分配/读盘负载。
  for (let pid = 401; pid <= 404; pid += 1) {
    plan.processes.push({
      pid, programName: `S5_Service_${pid}`, role: 'APP', workloadKind: 'BATCH',
      mainScriptFunc: 's5_steady_work', priority: 5,
    });
  }
  // 磁盘压力窗口 [3000, 5500)：延迟放大到 1500‰（即 1.5 倍、+50% 延迟），磁盘读按 300‰（30%）概率钉住用户缓冲页。
  plan.diskModifiers = [
    { fromTick: 3000, toTick: 5500, latencyMultiplierPermille: 1500, pinUserBufPermille: 300 },
  ];

  // 每 20 tick 一轮：平时每宿主 1 个任务，3000~5500 洪峰窗口每宿主 3 个（严格 3 倍），85% 快 / 15% 慢。
  for (let t = 20; t < DURATION_TICKS; t += 20) {
    // 洪峰判定区间与磁盘修饰器窗口 [3000, 5500) 完全对齐（左闭右开）。
    const surge = t >= 3000 && t < 5500;
    const perHost = surge ? 3 : 1;
    for (let host = 0; host < 4; host += 1) {
      const pid = 401 + host;
      for (let n = 0; n < perHost; n += 1) {
        // 每个派生项抽 1 次游标决定快慢（85% 快、15% 慢），快慢持有区间不同。
        const fast = nextArrival() < 0.85;
        const seq = arrivalSeq++;
        const site = fast ? SITE_S5_FAST : SITE_S5_SLOW;
        plan.spawnPlan.push({
          emitTick: t, arrivalSeq: seq, pid, kind: 'KLT',
          scriptFunc: fast ? 's5_fast_task' : 's5_slow_task', count: 1,
          // 用纯函数预计算计划持有节拍数（外部到达序号乘以步长作逻辑序号，跨策略组完全一致）。
          plannedHoldTicks: computePlannedHoldTicks(rootSeed, 'S5', t, seq * ORDINAL_STRIDE, site, 0),
        });
      }
    }
  }

  // 周期补充携带 pinUserBuf=true 的磁盘 I/O 任务，供窗口内按 30% 概率钉页。
  // ioSeqOffset 为跨波次累计偏移，确保钉页任务之间 arrivalSeq 互不重复。
  let ioSeqOffset = 0;
  for (let t = 50; t < DURATION_TICKS; t += 250) {
    const surge = t >= 3000 && t < 5500;
    // 平时每 250 tick 投 2 个钉页任务，洪峰窗口加倍为 4 个。
    const count = surge ? 4 : 2;
    for (let n = 0; n < count; n += 1) {
      // arrivalSeq 加上 50000 大偏移（远大于主流 arrivalSeq 最大值），与主派生流序号段严格不重叠。
      const seq = arrivalSeq + 50000 + ioSeqOffset;
      ioSeqOffset += 1;
      // t 恒为 50 的倍数故 t/50 为整数，(t/50 + n) % 4 把钉页任务均匀轮换散布到 401..404 四个宿主。
      plan.spawnPlan.push({
        emitTick: t, arrivalSeq: seq, pid: 401 + ((t / 50 + n) % 4), kind: 'KLT',
        scriptFunc: 's5_io_pin_task', count: 1,
      });
    }
  }
  // 洪峰窗口 [3000, 5500) 追加偏斜向 FAST 寿命档的高并发大对象需求（worldChannels + batchArrivalPlan）：
  // 全局总需求约两千余片仍远低于 4096 公共池上限，G4 可通过零预留公共池平滑借用保持 1000‰ 准入、0 OOM；
  // 而 G3 固定配额（Z_FAST 仅 ~1365 片含借用栈）会被偏斜洪峰打穿触发真实 OOM 与准入下滑，满足 H2 与 §10.5 验收预期。
  plan.worldChannels = [
    { pid: 401, channelTag: 'surge_fast', role: 'klt' },
  ];
  let worldOrdinal = 0;
  let fastCallOrdinal = 0;
  for (let emitTick = 3000; emitTick < 5500; emitTick += 20) {
    const items: PlannedBatchItem[] = [];
    for (let i = 0; i < 30; i += 1) {
      worldOrdinal += 1;
      const fOrd = fastCallOrdinal++;
      items.push({
        itemKey: `${emitTick}:sf:${i}`,
        logicalTaskOrdinal: -worldOrdinal,
        siteCallOrdinalInTask: fOrd,
        varName: `sf${i}`,
        sizeBytes: 32768,
        plannedHoldTicks: computePlannedHoldTicks(rootSeed, 'S5', emitTick, -worldOrdinal, SITE_S5_FAST, fOrd),
      });
    }
    plan.batchArrivalPlan.push({
      emitTick,
      pid: 401,
      channelTag: 'surge_fast',
      allocSiteId: SITE_S5_FAST,
      items,
    });
  }

  // 两路派生流合并后统一排序：先按 emitTick 升序，同刻再按 arrivalSeq 升序，保证到达处理顺序确定。
  plan.spawnPlan.sort((a, b) => a.emitTick - b.emitTick || a.arrivalSeq - b.arrivalSeq);
  return plan;
}

function buildS6(rootSeed: number): ScenarioPlan {
  const plan = emptyPlan('S6');
  plan.processes = [
    { pid: 701, programName: 'S6_BizService', role: 'APP', workloadKind: 'BATCH' },
  ];
  plan.initialThreads = [];
  // S6 仅声明一条 main 世界通道且 role='main'：绑定 701 的主 KSE 作为唯一世界代表 KSE。
  // 该代表 KSE 被内核标为世界驱动（常驻挂起、不跑普通脚本、不抢 CPU），专门负责持有全部批次句柄。
  // 因为始终只有 1 个代表 KSE 且只用 SITE_S6_BIZ 这一个站点号，所有分配映射到同一个画像上下文键，策略看到的才是“同一代码路径寿命相位切换”。
  plan.worldChannels = [{ pid: 701, channelTag: 'main', role: 'main' }];

  // worldOrdinal 控制负逻辑序号序列；siteCallOrdinal 为全场景跨批次共享的站点调用序号计数器。
  let worldOrdinal = 0;
  let siteCallOrdinal = 0;
  // 共 1000 批：emitTick = 0, 20, …, 19980，覆盖慢相位（0~4999）、快相位（5000~11999）、慢相位（12000~）全过程。
  for (let k = 0; k < 1000; k += 1) {
    const emitTick = 20 * k;
    const items: PlannedBatchItem[] = [];
    for (let indexInBatch = 0; indexInBatch < 4; indexInBatch += 1) {
      // 每批 4 项：worldOrdinal 先加后取负得到 -1..-4000；ordinalInTask 用跨批单调递增计数器 0..3999。
      worldOrdinal += 1;
      const ordinalInTask = siteCallOrdinal++;
      const logicalTaskOrdinal = -worldOrdinal;
      items.push({
        itemKey: `${emitTick}:main:${indexInBatch}`,
        logicalTaskOrdinal,
        siteCallOrdinalInTask: ordinalInTask,
        varName: 'b' + indexInBatch,
        // 固定 1024B 尺寸：彻底排除尺寸分布变化干扰，让策略只能依靠真实释放反馈学习寿命相位翻转。
        sizeBytes: 1024,
        // 计划持有期在相位内取冻结区间（慢 [2600,3600] / 快 [60,110]），emitTick 作为相位参考时刻决定档位。
        plannedHoldTicks: computePlannedHoldTicks(rootSeed, 'S6', emitTick, logicalTaskOrdinal, SITE_S6_BIZ, ordinalInTask),
      });
    }
    plan.batchArrivalPlan.push({
      emitTick, pid: 701, channelTag: 'main', allocSiteId: SITE_S6_BIZ, items,
    });
  }
  return plan;
}

function buildHS1(rootSeed: number): ScenarioPlan {
  const plan = emptyPlan('H-S1');
  const nextArrival = makeArrivalSource(rootSeed, 'H-S1');
  // 两个空载宿主交替承载派生流；寿命与尺寸分布都不参与调参，留作独立留出验证。
  plan.processes = [
    { pid: 801, programName: 'HS1_Host_A', role: 'APP', mainScriptFunc: 'host_idle_loop' },
    { pid: 802, programName: 'HS1_Host_B', role: 'APP', mainScriptFunc: 'host_idle_loop' },
  ];
  // 4 组三档寿命权重（总和均为 100）：随时间窗口轮换，使寿命混合比例非平稳变化。
  const weightWindows = [
    [45, 30, 25], [55, 25, 20], [40, 40, 20], [40, 25, 35],
  ];
  // 三档寿命对应的持有区间：短 [80,320]、中 [600,1600]、长 [2400,4200]。
  const lifeRanges: Array<[number, number]> = [[80, 320], [600, 1600], [2400, 4200]];
  let arrivalSeq = 0;
  let siteCounter = 0;
  for (let t = 20; t < DURATION_TICKS; t += 20) {
    // 每 4000 tick 切换一次权重窗口，模 4 循环往复（0、1、2、3、0、1…）。
    const windowIndex = Math.floor(t / 4000) % 4;
    const weights = weightWindows[windowIndex]!;
    // 每 200 tick 把这一波派生任务整体换到另一个宿主（801 与 802 每 200 tick 轮换）。
    const hostGroup = Math.floor(t / 200);
    const pid = hostGroup % 2 === 0 ? 801 : 802;
    for (let n = 0; n < 2; n += 1) {
      // 第 1 次随机抽样：在 [0,100) 按当前窗口三段权重命中短/中/长寿命档。
      const draw = nextArrival() * 100;
      const lifeIdx = draw < weights[0]! ? 0 : draw < weights[0]! + weights[1]! ? 1 : 2;
      const [lo, hi] = lifeRanges[lifeIdx]!;
      // 6 个独立分配站点轮转使用（hs1_site_0..5 模板函数名各异，静态站点号各不相同）。
      const siteIdx = siteCounter % 6;
      siteCounter += 1;
      plan.spawnPlan.push({
        emitTick: t, arrivalSeq: arrivalSeq++, pid, kind: 'KLT',
        scriptFunc: `hs1_site_${siteIdx}`, count: 1,
        // 第 2 次随机抽样：在选中寿命档区间内均匀抽具体持有节拍数；尺寸则在模板里按 -4 非均匀权重现场抽取。
        plannedHoldTicks: uniformInt(lo, hi, nextArrival()),
      });
    }
  }
  return plan;
}

function buildHS2(rootSeed: number): ScenarioPlan {
  const plan = emptyPlan('H-S2');
  const nextArrival = makeArrivalSource(rootSeed, 'H-S2');
  // 4 个空载宿主进程 PID 811..814（箭头函数内 as ProcessRole 仅收窄字面量类型，无运行期转换）。
  plan.processes = [811, 812, 813, 814].map((pid) => ({
    pid, programName: `HS2_Host_${pid}`, role: 'APP' as ProcessRole, mainScriptFunc: 'host_idle_loop',
  }));
  // 两档持有区间：偏短 [110,270] 与偏长 [1500,2600]。
  const lifeRanges: Array<[number, number]> = [[110, 270], [1500, 2600]];
  let arrivalSeq = 0;
  let itemIndex = 0;
  // 非共享项独立计数器：只对非共享项递增，保证非共享部分严格一磁盘一网络交替（恰好 50%/50%）。
  let nonSharedIndex = 0;
  for (let t = 20; t < DURATION_TICKS; t += 20) {
    // 每 2500 tick 一次强度翻倍持续 500 tick。
    const pulse = t % 2500 < 500;
    // 脉冲期每 20 tick 派生 4 个，其余时间派生 2 个（脉冲期强度严格为平时的 2 倍）。
    const perWave = pulse ? 4 : 2;
    for (let n = 0; n < perWave; n += 1) {
      const idx = itemIndex++;
      const isShared = idx % 4 === 0; // 精确 25% 共享所有权移交流转
      // 非共享部分严格 50% 磁盘 I/O、50% 网络长等，全部在 I/O 后按 plannedHoldTicks 跨边界持有。
      const scriptFunc = isShared
        ? 'hs2_shared_cycle'
        : nonSharedIndex++ % 2 === 0 ? 'hs2_disk_task' : 'hs2_net_task';
      // 持有区间按总项下标奇偶严格交替分配短档与长档（各 50%），与 I/O 类型独立组合。
      const [lo, hi] = lifeRanges[idx % 2]!;
      plan.spawnPlan.push({
        // 宿主按每 200 tick 一档在 811..814 四个 PID 间轮转；到达序号统一递增。
        emitTick: t, arrivalSeq: arrivalSeq++, pid: 811 + (Math.floor(t / 200) % 4),
        kind: 'KLT', scriptFunc, count: 1,
        plannedHoldTicks: uniformInt(lo, hi, nextArrival()),
      });
    }
  }
  return plan;
}

function buildCustom(rootSeed: number, options?: ScenarioBuildOptions): ScenarioPlan {
  // 以 S1 为基础蓝本，派生 CUSTOM 计划。
  const base = buildS1(rootSeed);
  const plan: ScenarioPlan = {
    ...base,
    scenarioId: 'CUSTOM',
    name: getScenarioName('CUSTOM'),
    // 对三个含对象的数组逐元素浅拷贝：后续缩放持有期时修改的是副本，绝不污染已生成的 S1 基础对象。
    spawnPlan: base.spawnPlan.map((item) => ({ ...item })),
    initialThreads: base.initialThreads.map((item) => ({ ...item })),
    processes: base.processes.map((item) => ({ ...item })),
    batchArrivalPlan: [],
  };
  // 两个缩放参数缺省均为 1000（即 100% 原样保留、寿命不变）。
  const arrivalRate = options?.arrivalRatePermille ?? 1000;
  const lifeRatio = options?.lifeRatioPermille ?? 1000;
  // 使用 CUSTOM 专属随机流按千分比概率过滤派生项：相同种子与 arrivalRate 下保留的子集恒定。
  const nextArrival = makeArrivalSource(rootSeed, 'CUSTOM');
  plan.spawnPlan = plan.spawnPlan.filter(() => nextArrival() * 1000 < arrivalRate);
  if (lifeRatio !== 1000) {
    for (const item of plan.spawnPlan) {
      if (item.plannedHoldTicks !== undefined) {
        // 持有期按比例缩放并四舍五入取整，最小钳制为 1 tick 防止出现 0 或负寿命。
        item.plannedHoldTicks = Math.max(1, Math.round(item.plannedHoldTicks * lifeRatio / 1000));
      }
    }
  }
  return plan;
}

// 按目标时长裁剪或周期延拓场景计划（仅在调用方显式请求非默认 20000 tick 时生效）：
// - 缩短：保留 emitTick < target 的派生项与批次，并截断磁盘压力窗；
// - 拉长：按基础周期重复投递负载，并对 arrivalSeq / 负向 logicalTaskOrdinal / siteCallOrdinalInTask 做单调不碰撞平移。
function resizeScenarioPlanDuration(plan: ScenarioPlan, rawDuration: number | undefined): ScenarioPlan {
  if (rawDuration === undefined || !Number.isFinite(rawDuration)) return plan;
  const target = Math.max(1000, Math.min(200000, Math.floor(rawDuration)));
  if (target === plan.durationTicks) return plan;

  if (target < plan.durationTicks) {
    plan.spawnPlan = plan.spawnPlan.filter((item) => item.emitTick < target);
    plan.batchArrivalPlan = plan.batchArrivalPlan.filter((batch) => batch.emitTick < target);
    plan.diskModifiers = plan.diskModifiers
      .filter((mod) => mod.fromTick < target)
      .map((mod) => ({ ...mod, toTick: Math.min(mod.toTick, target) }));
    plan.durationTicks = target;
    return plan;
  }

  const baseDuration = Math.max(1, plan.durationTicks);
  const baseSpawn = plan.spawnPlan.slice();
  const baseBatches = plan.batchArrivalPlan.slice();
  const baseDisks = plan.diskModifiers.slice();

  let maxSeq = -1;
  for (const s of baseSpawn) {
    if (s.arrivalSeq > maxSeq) maxSeq = s.arrivalSeq;
  }
  const seqStride = Math.max(100000, maxSeq + 1000);

  let maxNegAbs = 0;
  const siteOrdStride = new Map<string, number>();
  for (const batch of baseBatches) {
    const siteKey = `${batch.channelTag}|${batch.allocSiteId}`;
    let nextOrd = siteOrdStride.get(siteKey) ?? 0;
    for (const item of batch.items) {
      const absOrd = Math.abs(item.logicalTaskOrdinal);
      if (absOrd > maxNegAbs) maxNegAbs = absOrd;
      if (item.siteCallOrdinalInTask + 1 > nextOrd) nextOrd = item.siteCallOrdinalInTask + 1;
    }
    siteOrdStride.set(siteKey, nextOrd);
  }
  const negStride = Math.max(100000, maxNegAbs + 1000);

  for (let cycle = 1; cycle * baseDuration < target; cycle += 1) {
    const offset = cycle * baseDuration;
    for (const s of baseSpawn) {
      const emitTick = s.emitTick + offset;
      if (emitTick >= target) continue;
      plan.spawnPlan.push({
        ...s,
        emitTick,
        arrivalSeq: s.arrivalSeq + cycle * seqStride,
      });
    }
    for (const batch of baseBatches) {
      const emitTick = batch.emitTick + offset;
      if (emitTick >= target) continue;
      const ordShift = cycle * (siteOrdStride.get(`${batch.channelTag}|${batch.allocSiteId}`) ?? 0);
      plan.batchArrivalPlan.push({
        ...batch,
        emitTick,
        items: batch.items.map((item) => ({
          ...item,
          itemKey: `${emitTick}:c${cycle}:${item.itemKey}`,
          logicalTaskOrdinal: item.logicalTaskOrdinal - cycle * negStride,
          siteCallOrdinalInTask: item.siteCallOrdinalInTask + ordShift,
        })),
      });
    }
    for (const mod of baseDisks) {
      const fromTick = mod.fromTick + offset;
      if (fromTick >= target) continue;
      plan.diskModifiers.push({
        ...mod,
        fromTick,
        toTick: Math.min(target, mod.toTick + offset),
      });
    }
  }

  plan.durationTicks = target;
  return plan;
}

export function buildScenarioPlan(id: ScenarioId, rootSeed: number, options?: ScenarioBuildOptions): ScenarioPlan {
  let plan: ScenarioPlan;
  // 按场景 ID 分发到对应生成器；S3 拓扑固定无需种子；CUSTOM 内部已自行处理到达率/寿命缩放并返回前再按需调时长。
  switch (id) {
    case 'S1': plan = buildS1(rootSeed); break;
    case 'S2': plan = buildS2(rootSeed); break;
    case 'S3': plan = buildS3(); break;
    case 'S4': plan = buildS4(rootSeed); break;
    case 'S5': plan = buildS5(rootSeed); break;
    case 'S6': plan = buildS6(rootSeed); break;
    case 'H-S1': plan = buildHS1(rootSeed); break;
    case 'H-S2': plan = buildHS2(rootSeed); break;
    case 'CUSTOM': return resizeScenarioPlanDuration(buildCustom(rootSeed, options), options?.durationTicks);
  }

  // 冻结场景默认参数不受默认 1000 影响；显式传入非 1000 时对派生计划做确定性缩放。
  const arrivalRate = options?.arrivalRatePermille ?? 1000;
  const lifeRatio = options?.lifeRatioPermille ?? 1000;
  // 到达率过滤使用独立的“场景ID:rate”种子流，不改变原本生成器里的默认随机序列状态。
  if (arrivalRate !== 1000 && plan.spawnPlan.length > 0) {
    const nextArrival = makeArrivalSource(rootSeed, id + ':rate');
    plan.spawnPlan = plan.spawnPlan.filter(() => nextArrival() * 1000 < arrivalRate);
  }
  // 寿命比例非默认时，同时缩放外部派生计划与世界通道批次计划的持有节拍数（已设置该字段者），保持最小 1 tick。
  if (lifeRatio !== 1000) {
    for (const item of plan.spawnPlan) {
      if (item.plannedHoldTicks !== undefined) {
        item.plannedHoldTicks = Math.max(1, Math.round(item.plannedHoldTicks * lifeRatio / 1000));
      }
    }
    for (const batch of plan.batchArrivalPlan) {
      for (const item of batch.items) {
        item.plannedHoldTicks = Math.max(1, Math.round(item.plannedHoldTicks * lifeRatio / 1000));
      }
    }
  }
  // 若外部指定了自定义对比总时长（如交互端延长观测至 40000~100000 tick），对计划执行确定性裁剪或延拓。
  resizeScenarioPlanDuration(plan, options?.durationTicks);
  // 触发模板字典初始化校验（确保所有引用脚本存在）。
  const templates = getAllTemplates();
  // 汇总初始进程主脚本、初始线程脚本、派生计划脚本三处引用做存在性检查（世界批次走站点号锚点，由装载期保证模板存在）。
  for (const spec of [...plan.processes.map((p) => p.mainScriptFunc), ...plan.initialThreads.map((t) => t.scriptFunc), ...plan.spawnPlan.map((s) => s.scriptFunc)]) {
    if (spec !== undefined && !templates[spec]) throw new Error('场景引用了未定义脚本模板：' + spec);
  }
  return plan;
}

/** T1 固定 16 执行流承载方式夹具（主 KSE 直接兼任第 1 个执行流载体，不多算）。 */
export function buildT1Plan(model: 'KLT' | 'ULT' | 'LWP' | 'FIBER', _rootSeed: number): ScenarioPlan {
  // _rootSeed 以下划线前缀标明本夹具为纯静态拓扑、不消耗种子。
  const plan = emptyPlan('CUSTOM');
  plan.name = `T1-${model} 16 执行流承载夹具`;
  // 单一进程 9001：除 KLT 外主 KSE 设 pureCarrier=true（纯载体，不为自己另领用户栈块）。
  plan.processes = [{
    pid: 9001, programName: `T1_${model}`, role: 'APP', workloadKind: 'IO_HEAVY',
    mainScriptFunc: 't1_work', pureCarrier: model !== 'KLT',
  }];

  if (model === 'KLT') {
    // KLT 模型：主 KSE 自身也运行 t1_work 并领用户栈（取消 pureCarrier），另建 15 个 KLT，合计恰好 16 个 KLT（16 份内核栈+16 份用户栈）。
    plan.processes[0]!.pureCarrier = false;
    plan.initialThreads = [{ kind: 'KLT', scriptFunc: 't1_work', count: 15, pid: 9001 }];
  } else if (model === 'ULT') {
    // ULT 模型：16 个 ULT 缺省全部绑定到主 KSE（M:1），共享主 KSE 1 份内核栈，各自拥有用户栈共 32 片。
    plan.initialThreads = [{ kind: 'ULT', scriptFunc: 't1_work', count: 16, pid: 9001 }];
  } else if (model === 'LWP') {
    // LWP 模型：主 KSE 加入 t1lwp 载体组充当第 1 个 LWP，再建 3 个 LWP 凑成 4 个 LWP 载体（M:N = 16:4）。
    plan.processes[0]!.includeMainInLwpGroupTag = 't1lwp';
    plan.initialThreads = [
      { kind: 'LWP', scriptFunc: 't1_work', count: 3, pid: 9001, lwpGroupTag: 't1lwp' },
      { kind: 'LWP_UCB', scriptFunc: 't1_work', count: 16, pid: 9001, carrierGroupTag: 't1lwp' },
    ];
  } else {
    // FIBER 模型：16 个 Fiber 挂在纯载体主 KSE 上，共享 1 份内核栈且不分配独立用户栈物理片。
    plan.initialThreads = [{ kind: 'FIBER', scriptFunc: 't1_work', count: 16, pid: 9001 }];
  }
  return plan;
}
