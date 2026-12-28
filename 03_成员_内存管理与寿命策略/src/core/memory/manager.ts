/**
 * SimOS 内存管理器门面（v2.5.5 严格对齐方案 §3.3/§3.5.2/§3.7/§4.2~4.6/§6.3~6.5/§8.2）。
 * 实现 IMemoryManager 全部接口并保留内核总装/UI/测试约定的兼容扩展方法。
 */
// 统一从 types 以 type 导入全部契约类型，避免内存管理器在运行时反向依赖类型声明模块。
import type {
  AllocDecision, AllocOutcome, BlockRecord, CompactReport, FreeReason, IMemoryManager,
  KernelAllocRequest, LifeClass, MemoryDeps, MemoryRenderSnapshot, MetricsSnapshot, MonitorEvent,
  PageKind, PageTableEntry, PolicySwitches, ProcessPageTableHandle, SlabPageInfo, ZoneId,
  ZoneSummary, GlobalPressureView,
} from '../../../../01_组长_架构与内核/src/core/types';
// 两阶段半满页合并腾空算法独立在 defrag.ts，管理器只注入上下文并汇总 CPU 债务。
import { executeTwoPhaseCompaction } from './defrag';
// 不变量自检独立成模块，fast/deep 两档分级校验不阻塞日常跑批。
import { verifyMemoryInvariants, type InvariantContext } from './invariants';
import { MetricsSampler } from './metrics';
// 页表 vpn 分配、位图回收、映射写入与三张映射表视图均复用 pagetable 工具，保证三表规则一致。
import {
  allocateVpnSegment, createKernelMappingTable, createSharedMappingTable,
  PRIVATE_BITMAP_WORDS, PRIVATE_VPN_MAX, PRIVATE_VPN_MIN, releaseVpnSegment, setPageMapping,
  type MappingTable,
} from './pagetable';
// 物理页片池抽象统一封装 G3 私有池与公共 FreePool，管理器不手写散落的池切换判断。
import { PagePool, type PoolMode } from './pool';
// Slab 槽位查找与各类选页规则均为纯函数，便于独立单测与复现。
import {
  filterLifetimeCandidates, findFirstFreeSlot, isPageCompatibleForRequest, pickBestFitPage,
  pickFirstFitPage, pickG6Page, pickLifetimePage, pickNextFitPage, pickQuickFitPage, pickWorstFitPage,
  slotSizeFor, totalSlotsForSlotSize, type GlobalSlabMode,
} from './slab';
// 寿命区容器、下标换算与未满页索引维护函数集中从 zone 模块引入。
import {
  createZoneRuntimes, findZoneIndex, indexSlabPage, PAGE_SIZE, syncSlabPartialSite,
  unindexSlabPage, type ZoneRuntime,
} from './zone';

// 内核债务回调窄接口：整理消耗的真实 CPU 时间既要记到发起 KSE 头上，也要计入全局内核债务总账。
interface KernelDebtHooks {
  chargeKseDebt: (kseId: number, ticks: number) => void;
  addKernelDebtTotal: (ticks: number) => void;
}

// 运行时切换策略组模式的参数包，用于界面下拉或实验在同一管理器实例上切策略配置。
interface SetGroupModeOptions {
  groupId: string;
  poolMode: PoolMode;
  globalMode?: GlobalSlabMode | null;
  switches?: Partial<PolicySwitches>;
}

// 内存指标扩展返回类型：在标准 41 字段快照外附带兼容旧调用的 tick 与分配/释放累计。
export type MemoryMetricsResult = MetricsSnapshot & {
  tick: number;
  allocCount: number;
  freeCount: number;
  strandedByteTicks: number;
};

// 渲染快照扩展返回类型：附带公共空闲片数、逻辑时刻和物理片整数归属副本。
export type MemoryRenderResult = MemoryRenderSnapshot & {
  freePoolFrames: number;
  tick: number;
  owner: Int16Array;
};

/** 业务用户块判定：用户业务通道且非内核所有、非内核栈（栈块、内核缓冲天然排除）。 */
// 业务块口径全局唯一：寿命画像学习、业务准入率和退出业务块回收都只针对这一类块。
export function isBusinessUserBlock(b: BlockRecord): boolean {
  return b.channel === 'BUSINESS' && !b.isKernelOwned && !b.isKernelStack;
}

// 按策略组与池模式推导默认五开关，保证未显式注入开关时各对照组也满足预设真值表。
function presetSwitchesFor(groupId: string, poolMode: PoolMode, globalMode: GlobalSlabMode): PolicySwitches {
  if (poolMode === 'GLOBAL') {
    const siteMode = globalMode === 'SITE' || groupId.startsWith('G6');
    if (siteMode) {
      // G6 纯站点聚簇对照：不做行为轨迹与寿命画像，但开启站点聚簇与合并腾空，隔离“静态聚簇”单一变量。
      return {
        enable_behavior_trace: false,
        enable_online_profile: false,
        enable_anchor_bind: true,
        enable_context_cluster: true,
        enable_compaction: true,
      };
    }
    // 所有经典放置策略采用同一组开关：只改变选页算法这一自变量，同时保留页缓存
    // 锚点 LRU 回收（保证缓存救急能力一致），关闭聚簇与合并腾空。
    return {
      enable_behavior_trace: false,
      enable_online_profile: false,
      enable_anchor_bind: true,
      enable_context_cluster: false,
      enable_compaction: false,
    };
  }
  // 划分寿命区（含 G3/G4/A 组）默认五开关全开，消融组由外部传入 partial switches 单独覆盖。
  return {
    enable_behavior_trace: true,
    enable_online_profile: true,
    enable_anchor_bind: true,
    enable_context_cluster: true,
    enable_compaction: true,
  };
}

/**
 * 从策略组编号解析 GLOBAL 选页算法。
 *
 * 预设表是界面展示的权威来源，但 Kernel 为保持公共接口冻结，只向 MemoryManager
 * 传入 groupId。该映射让 MemoryManager 在缺少显式 globalMode 时也能得到与预设
 * 完全一致的行为，避免“下拉框写着 Worst Fit，实际仍跑 First Fit”的假策略。
 */
function inferGlobalMode(groupId: string, explicit?: GlobalSlabMode | null): GlobalSlabMode {
  if (explicit) return explicit;
  if (groupId.startsWith('G6')) return 'SITE';
  if (groupId.startsWith('G2')) return 'BF';
  if (groupId.startsWith('C1')) return 'NF';
  if (groupId.startsWith('C2')) return 'WF';
  if (groupId.startsWith('C3')) return 'QF';
  return 'FF';
}

// 由 GLOBAL 算法反查无 groupId 独立构造时使用的稳定名称；仅用于默认诊断与开关推导。
function defaultGroupIdForGlobalMode(globalMode: GlobalSlabMode): string {
  switch (globalMode) {
    case 'SITE': return 'G6_SITE_ONLY';
    case 'BF': return 'G2_BF';
    case 'NF': return 'C1_NF';
    case 'WF': return 'C2_WF';
    case 'QF': return 'C3_QF';
    default: return 'G1_FF';
  }
}

export class MemoryManager implements IMemoryManager {
  // 物理总片数固定（默认 4096），构造后只读。
  readonly totalFrames: number;
  // 共享引用池的 owner 整数数组：-1 公共空闲、-2 全局混放占用、0..K-1 寿命区数组下标。
  readonly owner: Int16Array;
  // 三张互不重叠的映射表及其反向索引：内核页表、全局共享页表；进程私有表按 PID 存于 pageTables。
  readonly kernelPageTable = new Map<number, PageTableEntry>();
  readonly kernelSharedPageTable = new Map<number, PageTableEntry>();
  readonly kernelPfnToVpn = new Map<number, number>();
  readonly shmPfnToVpn = new Map<number, number>();
  readonly zones: ZoneRuntime[];
  // 持有者标签 -> 块号集合 索引：支撑按持有者或 PID 前缀快速回收与权限核对。
  readonly holderBlocks = new Map<string, Set<number>>();
  // 命名全局 FIFO 队列存的是 blockId，所有权标签同步为 'QUEUE:'+队列名。
  readonly queueBuffers = new Map<string, number[]>();

  // 包装内核页表与共享页表的统一 MappingTable 视图（含各自 vpn 号段与位图）。
  private readonly kernelMappingTable: MappingTable;
  private readonly sharedMappingTable: MappingTable;
  private readonly pool: PagePool;
  // 当前非空 Slab 页主表（pfn -> 页元数据）；liveSlots 归 0 的页立即从表中删除。
  private readonly slabPages = new Map<number, SlabPageInfo>();
  // GLOBAL 模式下按槽尺寸档索引全局所有非空 Slab 页，避免 G1/G2/G6 每次全扫 slabPages。
  private readonly globalSlabBySlotSize = new Map<number, Set<number>>();
  // 全部块记录主表（含已释放历史块，供自检与审计追溯）；存活块号另存 aliveBlockIds 加速遍历。
  private readonly blocks = new Map<number, BlockRecord>();
  private readonly aliveBlockIds = new Set<number>();
  // 进程私有映射块索引：进程退出时快速定位其名下私有业务块。
  private readonly privateBlocksByPid = new Map<number, Set<number>>();
  // 当前活跃且非延迟的栈块集合：保护栈块不被用户态 sys_free 误释放。
  private readonly stackBlockIds = new Set<number>();
  private readonly activeStackIds = new Set<number>(); // 含延迟未解钉但仍未释放的栈块，用于占片统计
  // 栈块创建者 PID 记录：内核栈映射在 KERNEL 表（ownerPidForMapping=0），退出回收须按创建者 PID 找回。
  private readonly stackCreatorPid = new Map<number, number>();
  // 处于 DMA 钉住等待解钉回收状态的块集合。
  private readonly deferredBlockIds = new Set<number>();
  private readonly deferredProcessCounted = new Set<number>(); // 已加过私有 deferredMappingCount 的块
  // 进程页表句柄表：唯一存储 pageTable/pfnToVpn/vpnBitmap 与延迟计数，供 PID 复用时复位。
  private readonly pageTables = new Map<number, ProcessPageTableHandle>();
  private readonly metricsSampler: MetricsSampler;

  // blockId 从 1 单调递增分配，0 保留为无效句柄哨兵，确保不复用旧句柄导致悬空引用。
  private nextBlockId = 1;
  private deps: MemoryDeps;
  private localSwitches: PolicySwitches;
  private groupId: string;
  private globalMode: GlobalSlabMode;
  /**
   * Next Fit 的物理页框环游标，保存“上次分配页的后一格”。
   *
   * 其余算法不使用该字段。每次进入 GLOBAL/Next Fit 都从 0 开始，策略切换时复位，
   * 确保同一实例重放时不受旧策略游标污染。由 free/compact/exit 腾出的 PFN 不特殊
   * 拨动游标：Next Fit 下轮扫描到它时若兼容自然可以选中，符合该算法的状态定义。
   */
  private nextFitCursor = 0;
  /**
   * Quick Fit 的尺寸桶热页栈：slotSize -> PFN 数组（旧 → 新）。
   *
   * 新开的 Slab 页或刚有槽位释放而重新出现空槽的页会被移到栈顶；QF 分配时优先
   * 复用栈顶仍兼容的页。这样 C3_QF 与每次从最小 PFN 扫描的 G1_FF 具有可观测的
   * 不同放置结果，不再只是同一个精确尺寸桶的别名。满载/回收/不兼容的 PFN 由
   * 选页函数和统一的移除原语惰性清理，栈规模最多等于同尺寸档页面数。
   */
  private readonly quickFitRecentPfns = new Map<number, number[]>();
  // K 寿命区数量配置（2/3/5），构造时锁定并决定 zones 数组结构。
  private readonly kConfig: 2 | 3 | 5;

  private currentTick = 0;
  // CPU 忙碌千分比由内核写入，供构造全局压力视图传给选区策略参考。
  private cpuBusyPermille = 0;
  // 上次执行合并腾空的时刻，-1 表示从未整理；用于计算距上次整理间隔 tick 数。
  private lastCompactAnyTick = -1;

  // M 独立维护的指标计数（K 接管后部分宏观字段由 K 覆盖）
  // 初次底层 sys_alloc 失败计数（含后续重试成功的）与最终重试耗尽放弃计数严格分开统计。
  private initialStarveCount = 0;
  private initialStarveSmall = 0;
  private initialStarveBig = 0;
  private oomRejectCount = 0;
  private oomRejectSmall = 0;
  private oomRejectBig = 0;
  // blocksFreedCount 仅计 SYS_FREE 与 TIMER_FREE，排除内核回收与退出兜底以消除吞吐统计歧义。
  private blocksFreedCount = 0;
  private crossThreadFreeCount = 0;
  private busyFreeCount = 0;
  private invalidFreeCount = 0;
  // slabPagesRecycled 计 Slab 页腾空退出次数；pool.pageRecycleCount 只计物理片真正回公共 FreePool 次数。
  private slabPagesRecycled = 0;
  private movedSlotsTotal = 0;
  private compactCpuTicksSpent = 0;
  private compactionDebtTicksTotal = 0;
  private allocCount = 0;
  private freeCount = 0;
  // 业务准入率分子分母：只统计业务用户申请，避免内核页缓存或栈申请稀释业务 OOM 表现。
  private admissionBizTotal = 0;
  private admissionBizOk = 0;

  // 内核注入的债务记账钩子，未注入时仅做内存内部指标累加（独立单测场景）。
  private debtHooks: KernelDebtHooks | null = null;
  private decisionListener: ((pid: number, tick: number, decision: AllocDecision, sizeBytes: number) => void) | null = null;

  constructor(
    totalFrames = 4096,
    depsOrEmit?: Partial<MemoryDeps> | ((ev: MonitorEvent) => void),
    options?: { groupId?: string; kConfig?: 2 | 3 | 5; globalMode?: GlobalSlabMode },
  ) {
    // 物理片数必须是正整数，否则 owner 定长数组与守恒模型无意义。
    if (!Number.isInteger(totalFrames) || totalFrames <= 0) throw new RangeError('totalFrames 必须为正整数');
    this.totalFrames = totalFrames;
    this.kConfig = options?.kConfig ?? 3;
    this.zones = createZoneRuntimes(this.kConfig);

    // 第二参数兼容两种旧调用习惯：既可直接传监控事件回调函数，也可传部分 MemoryDeps 配置对象。
    const depsObj = typeof depsOrEmit === 'object' && depsOrEmit !== null ? depsOrEmit : undefined;
    const optGroup = options?.groupId ?? '';
    let poolMode: PoolMode = depsObj?.poolMode ?? 'LIFETIME_ZONES';
    // 未显式传 poolMode 时按策略组前缀推导配对模式：经典放置组均全局混放，G3 固定配额，其余零预留分区。
    if (!depsObj?.poolMode) {
      if (optGroup.startsWith('G1') || optGroup.startsWith('G2') || optGroup.startsWith('G6')
        || optGroup.startsWith('C1') || optGroup.startsWith('C2') || optGroup.startsWith('C3')) poolMode = 'GLOBAL';
      else if (optGroup.startsWith('G3')) poolMode = 'G3_QUOTA';
      else if (options?.globalMode) poolMode = 'GLOBAL';
    }
    const globalMode = inferGlobalMode(optGroup, options?.globalMode);
    this.globalMode = globalMode;
    this.groupId = options?.groupId
      ?? (poolMode === 'GLOBAL' ? defaultGroupIdForGlobalMode(globalMode) : poolMode === 'G3_QUOTA' ? 'G3_FQ' : 'G4_OURS');

    // 回退区选择：K=2 无普通区故回退到 Z_SLOW，K=3/5 回退到中性普通区 Z_NORMAL；外部传入非法区名时回退默认值。
    const defaultFallback: ZoneId = this.kConfig === 2 ? 'Z_SLOW' : 'Z_NORMAL';
    const fallbackCandidate = depsObj?.fallbackZoneId ?? defaultFallback;
    const fallbackZoneId = findZoneIndex(this.zones, fallbackCandidate) >= 0 ? fallbackCandidate : defaultFallback;

    this.localSwitches = presetSwitchesFor(this.groupId, poolMode, this.globalMode);
    // PagePool 通过闭包动态读取 this.deps.fallbackZoneId，确保后续 setGroupMode 修改回退区后池解析同步生效。
    this.pool = new PagePool(totalFrames, this.zones, poolMode, () => this.deps.fallbackZoneId);
    // owner 直接共享池内部同一 Int16Array 引用，保证外部读到的归属编码永远与池账本实时一致。
    this.owner = this.pool.owner;
    this.metricsSampler = new MetricsSampler(totalFrames * PAGE_SIZE);

    // 内核页表绑定 [400000,699999] 号段，全局共享页表绑定 [700000,999999] 号段，进程私有表用 [1,399999]。
    const kernelMaps = createKernelMappingTable(this.kernelPageTable, this.kernelPfnToVpn);
    this.kernelMappingTable = kernelMaps.table;
    const sharedMaps = createSharedMappingTable(this.kernelSharedPageTable, this.shmPfnToVpn);
    this.sharedMappingTable = sharedMaps.table;

    const emitFn: (ev: MonitorEvent) => void = typeof depsOrEmit === 'function'
      ? depsOrEmit
      : depsObj?.emitMonitorEvent ?? (() => {});

    // 默认依赖兜底：未注入外部策略引擎时按中性 UNKNOWN 落回退区，保证内存模块可独立构造与单测。
    const baseDeps: MemoryDeps = {
      poolMode,
      fallbackZoneId,
      isAnchorReclaimEnabled: () => this.deps.getPolicySwitches().enable_anchor_bind,
      getPolicySwitches: () => this.localSwitches,
      emitMonitorEvent: emitFn,
      // 普通策略不需要世界任务序号三元组，默认返回 null 体现不读取额外计划信息的白名单边界。
      getCurrentAllocCallOrdinals: () => null,
      decideAllocation: () => ({
        targetZoneId: this.deps.fallbackZoneId,
        lifeClassUsed: 'UNKNOWN',
        reasonCode: 'RC_UNKNOWN_NORMAL',
        reasonText: '未注入外部选区策略，按中性 UNKNOWN 落入回退区',
        zoneScores: {},
        requestPageMerge: false,
      }),
      reclaimCleanPageCache: () => 0,
      getProcessPageTable: (pid: number) => this.getProcessPageTable(pid),
    };
    this.deps = { ...baseDeps, ...(depsObj ?? {}) };
    // poolMode 与 emitMonitorEvent 以池初始化实际生效值为准，防止外部覆盖造成“池一种模式、依赖另一种模式”错位。
    this.deps.poolMode = poolMode;
    this.deps.emitMonitorEvent = emitFn;
    // 页表由 M 内部唯一维护并对外共享引用
    this.deps.getProcessPageTable = (pid: number) => this.getProcessPageTable(pid);
  }

  // ---------- 依赖与策略注入 ----------

  setDeps(patch: Partial<MemoryDeps>): void {
    // 合并补丁时强制保留内部 getProcessPageTable 实现：页表所有权必须唯一归 MemoryManager，防外部替换产生双份页表。
    const next: MemoryDeps = { ...this.deps, ...patch };
    next.getProcessPageTable = (pid: number) => this.getProcessPageTable(pid);
    if (patch.poolMode && patch.poolMode !== this.pool.poolMode) {
      // 池模式真正变化时重置物理池归属账本并同步重置默认五开关（外部显式传入开关回调则优先尊重外部）。
      this.pool.configure(patch.poolMode);
      // QF 热页栈依赖 GLOBAL 池的现有页集合；跨池模式后旧栈不再具有可比性，整体清空。
      this.quickFitRecentPfns.clear();
      next.poolMode = patch.poolMode;
      this.localSwitches = presetSwitchesFor(this.groupId, patch.poolMode, this.globalMode);
      next.getPolicySwitches = patch.getPolicySwitches ?? (() => this.localSwitches);
      next.isAnchorReclaimEnabled = patch.isAnchorReclaimEnabled ?? (() => next.getPolicySwitches().enable_anchor_bind);
    }
    this.deps = next;
  }

  setGroupMode(opts: SetGroupModeOptions): void {
    this.groupId = opts.groupId;
    // 全局选页子模式优先取显式参数；未给时由同一推断函数处理全部经典/实验组。
    this.globalMode = inferGlobalMode(opts.groupId, opts.globalMode);
    // 新策略从环首开始重放；游标属于算法运行状态，不能跨组继承。
    this.nextFitCursor = 0;
    // Quick Fit 热页顺序也属于上一策略的运行状态，切组时必须清零。
    this.quickFitRecentPfns.clear();
    this.deps.poolMode = opts.poolMode;
    this.deps.fallbackZoneId = this.kConfig === 2 ? 'Z_SLOW' : 'Z_NORMAL';
    this.localSwitches = { ...presetSwitchesFor(this.groupId, opts.poolMode, this.globalMode), ...(opts.switches ?? {}) };
    this.deps.getPolicySwitches = () => this.localSwitches;
    this.deps.isAnchorReclaimEnabled = () => this.deps.getPolicySwitches().enable_anchor_bind;
    // 切策略重建片池模式后重建 Slab 页索引，使现存页在新池模式下仍能被对应候选集正确检索到。
    this.pool.configure(opts.poolMode);
    this.globalSlabBySlotSize.clear();
    for (const page of this.slabPages.values()) {
      const zIdx = findZoneIndex(this.zones, page.ownerZone);
      if (zIdx >= 0) indexSlabPage(this.zones[zIdx]!, page);
      let set = this.globalSlabBySlotSize.get(page.slotSize);
      if (!set) {
        set = new Set<number>();
        this.globalSlabBySlotSize.set(page.slotSize, set);
      }
      set.add(page.pfn);
    }
    // 重置上次整理时刻，避免上一策略的冷却计时污染新策略的整理建议判断。
    this.lastCompactAnyTick = -1;
  }

  // 注入内核债务钩子：整理耗费的 CPU tick 通过回调计入真实调度债务，实现“整理有真实代价”而非假记账。
  setKernelDebtHooks(hooks: KernelDebtHooks): void {
    this.debtHooks = hooks;
  }

  // 注册分配决策观察者（供 UI 决策日志流或测试审计），每次 sysAlloc 结束统一回调一次。
  setDecisionListener(fn: (pid: number, tick: number, decision: AllocDecision, sizeBytes: number) => void): void {
    this.decisionListener = fn;
  }

  // CPU 忙碌千分比限制在 [0,1000] 整数区间，供全局压力视图使用。
  setCpuBusyPermille(permille: number): void {
    this.cpuBusyPermille = Math.max(0, Math.min(1000, Math.floor(permille)));
  }

  /** 内核每推进一个 tick 调用，驱动 16 tick 周期采样与 durationTicks。 */
  onTick(tick: number): void {
    // 时钟只增不减；采样器内部精确补齐 (旧时刻, 新时刻] 区间跨过的 16 倍数采样点。
    this.currentTick = Math.max(this.currentTick, Math.floor(tick));
    this.metricsSampler.advanceTo(this.currentTick, () => this.computeSampleInputs());
  }

  advanceMetricsTick(tick: number): void {
    this.onTick(tick);
  }

  // 轻量时钟同步：分配/释放等操作携带的 tick 若更靠后则推进内部时钟，供无显式 onTick 的独立测试使用。
  private noteTick(tick: number): void {
    if (Number.isFinite(tick) && tick > this.currentTick) this.currentTick = Math.floor(tick);
  }

  // ---------- 页表句柄与映射表访问 ----------

  // 创建全新进程页表句柄：私有 vpn 号段位图长度固定 PRIVATE_BITMAP_WORDS，初始非僵尸未销毁、延迟计数为 0。
  private createFreshHandle(pid: number): ProcessPageTableHandle {
    const handle: ProcessPageTableHandle = {
      pid,
      pageTable: new Map<number, PageTableEntry>(),
      pfnToVpn: new Map<number, number>(),
      vpnBitmap: new Uint32Array(PRIVATE_BITMAP_WORDS),
      deferredMappingCount: 0,
      isZombie: false,
      isDestroyed: false,
    };
    this.pageTables.set(pid, handle);
    return handle;
  }

  getProcessPageTable(pid: number): ProcessPageTableHandle {
    const existing = this.pageTables.get(pid);
    if (!existing) return this.createFreshHandle(pid);
    if (existing.isDestroyed) {
      // PID 复用时重新启用干净页表（原 Map/位图已清空归零）
      // 句柄对象本身复用（保持与 PCB 共享引用不变），但状态与内部容器全部清零，杜绝上一进程残留映射。
      existing.isDestroyed = false;
      existing.isZombie = false;
      existing.deferredMappingCount = 0;
      existing.pageTable.clear();
      existing.pfnToVpn.clear();
      existing.vpnBitmap.fill(0);
    }
    return existing;
  }

  // 为进程私有页表构造 MappingTable 视图，号段固定 [PRIVATE_VPN_MIN, PRIVATE_VPN_MAX]（1..399999）。
  private privateTableView(pid: number): MappingTable {
    const handle = this.getProcessPageTable(pid);
    return {
      pageTable: handle.pageTable,
      pfnToVpn: handle.pfnToVpn,
      vpnBitmap: handle.vpnBitmap,
      vpnMin: PRIVATE_VPN_MIN,
      vpnMax: PRIVATE_VPN_MAX,
    };
  }

  // 按块 mappingScope 精确选表：私有块查所属进程页表、共享块查全局共享表、内核块查内核表。
  // 这样跨进程移交共享句柄时双方查同一张全局共享表，不会误查接收方私有表导致找不到 vpn。
  private tableForMappingScope(scope: BlockRecord['mappingScope'], pid: number): MappingTable {
    if (scope === 'PROCESS') return this.privateTableView(pid);
    if (scope === 'KERNEL_SHARED') return this.sharedMappingTable;
    return this.kernelMappingTable;
  }

  // 按 Slab 页类别定位映射表：共享 Slab 页进共享表，内核 Slab 页进内核表，私有 Slab 页进 ownerPid 进程页表。
  private tableForSlabPage(page: SlabPageInfo): MappingTable {
    if (page.pageKind === 'USER_SHARED') return this.sharedMappingTable;
    if (page.pageKind === 'KERNEL') return this.kernelMappingTable;
    // 若进程页表句柄已存在直接复用其内部容器引用，不触发额外创建；不存在时才走 privateTableView 惰性创建。
    const handle = this.pageTables.get(page.ownerPid);
    if (handle) {
      return { pageTable: handle.pageTable, pfnToVpn: handle.pfnToVpn, vpnBitmap: handle.vpnBitmap, vpnMin: PRIVATE_VPN_MIN, vpnMax: PRIVATE_VPN_MAX };
    }
    return this.privateTableView(page.ownerPid);
  }

  // ---------- 持有者唯一原语与反向索引 ----------

  // 唯一持有者原语：本方案采用所有权移交语义而非多引用计数递减，存活块在任意时刻恰好 1 个持有者标签。
  // refCount 严格恒等于 handleHolders.size（存活为 1、释放为 0），绝不实现成 +=/-= 的可变引用计数。
  private setSoleHolder(b: BlockRecord, newTag: string): void {
    // 先把块号从旧持有者桶中摘除并清理空桶，保证 holderBlocks 与块内 handleHolders 严格互逆、无残留桶。
    if (b.handleHolders.size > 0) {
      for (const oldTag of b.handleHolders) {
        const bucket = this.holderBlocks.get(oldTag);
        if (bucket) {
          bucket.delete(b.blockId);
          if (bucket.size === 0) this.holderBlocks.delete(oldTag);
        }
      }
    }
    // 在同一同步调用内完成清空旧集合并立即加入新标签，外界观察不到“0 持有者”的中间态。
    b.handleHolders.clear();
    b.handleHolders.add(newTag);
    b.refCount = 1;
    let bucket = this.holderBlocks.get(newTag);
    if (!bucket) {
      bucket = new Set<number>();
      this.holderBlocks.set(newTag, bucket);
    }
    bucket.add(b.blockId);
  }

  // 初始持有者标签：内核非栈缓冲归 'KERNEL:ANCHOR' 锚点；用户线程发起记 pid:u{utid}，内核线程发起记 pid:kseId。
  private initialHolderTag(req: KernelAllocRequest, isKernelOwned: boolean, isKernelStack: boolean): string {
    if (req.channel === 'KERNEL_BUFFER' || (isKernelOwned && !isKernelStack)) return 'KERNEL:ANCHOR';
    return req.creatorUtid !== null ? `${req.pid}:u${req.creatorUtid}` : `${req.pid}:${req.kseId}`;
  }

  // 新块入账统一入口：同时登记主表、存活索引、进程私有索引、栈保护索引与初始持有者桶，防止漏登记。
  private registerAliveBlock(b: BlockRecord, initialTag: string, creatorPid: number): void {
    this.blocks.set(b.blockId, b);
    this.aliveBlockIds.add(b.blockId);
    // 私有块索引登记：供进程退出时只扫描本进程名下私有块，避免全表 O(N) 过滤。
    if (b.mappingScope === 'PROCESS') {
      let set = this.privateBlocksByPid.get(b.ownerPidForMapping);
      if (!set) {
        set = new Set<number>();
        this.privateBlocksByPid.set(b.ownerPidForMapping, set);
      }
      set.add(b.blockId);
    }
    // 栈块登记三处：活跃保护集合、含延迟在内的占片统计集合、以及创建者 PID 映射（内核栈属主找回的关键）。
    if (b.channel === 'USER_STACK' || b.channel === 'KERNEL_STACK') {
      this.stackBlockIds.add(b.blockId);
      this.activeStackIds.add(b.blockId);
      this.stackCreatorPid.set(b.blockId, creatorPid);
    }
    this.setSoleHolder(b, initialTag);
  }

  // ---------- 分配入口 ----------

  sysAlloc(req: KernelAllocRequest, opts?: { skipKseDebtCharge?: boolean }): AllocOutcome {
    this.noteTick(req.tick);
    const skipKseDebtCharge = opts?.skipKseDebtCharge === true;
    // 准入率分母只统计业务用户申请（不含栈和内核自有缓冲），避免内部流量稀释业务准入表现。
    const isBizReq = req.channel === 'BUSINESS' && !req.isKernelOwned && !req.isKernelStack;
    if (isBizReq) this.admissionBizTotal += 1;
    const outcome = this.sysAllocInternal(req, skipKseDebtCharge);
    if (outcome.ok) {
      this.allocCount += 1;
      if (isBizReq) this.admissionBizOk += 1;
    } else {
      // 单次底层失败只累计 initialStarveCount 及大/小请求细分，绝不在这里累加 oomRejectCount。
      // oomRejectCount 只在外层首次尝试加 3 次固定重试全失败放弃时由 recordMacroOomReject 累加。
      this.initialStarveCount += 1;
      if (req.sizeBytes <= 2048) this.initialStarveSmall += 1;
      else this.initialStarveBig += 1;
    }
    if (outcome.decision && this.decisionListener) {
      this.decisionListener(req.pid, req.tick, outcome.decision, req.sizeBytes);
    }
    return outcome;
  }

  private sysAllocInternal(req: KernelAllocRequest, skipKseDebtCharge: boolean): AllocOutcome {
    // 非正整数或零字节申请属于参数错误，直接返回失败且不消耗物理片、不进入选区流程。
    if (!Number.isInteger(req.sizeBytes) || req.sizeBytes <= 0) {
      const decision: AllocDecision = {
        targetZoneId: this.deps.fallbackZoneId, lifeClassUsed: 'UNKNOWN', reasonCode: 'RC_STARVE_FAIL',
        reasonText: '申请字节数非法（必须为正整数）', zoneScores: {}, requestPageMerge: false,
      };
      return { ok: false, blockId: -1, zoneId: null, decision };
    }

    const poolMode = this.pool.poolMode;
    const fallbackZone = this.deps.fallbackZoneId;
    const isStack = req.channel === 'KERNEL_STACK' || req.channel === 'USER_STACK';

    // 1. 栈通道最高优先级：基础设施 allocStackGroup（§4.5 第 2 条）
    // 栈先于一切寿命选区与业务 Slab 流程：独占 Frame-Group、不发寿命学习事件、不参与槽位合并。
    if (isStack) {
      const isKernelStack = req.channel === 'KERNEL_STACK';
      const npages = Math.ceil(req.sizeBytes / PAGE_SIZE);
      const zoneIdForBlock: ZoneId = poolMode === 'GLOBAL' ? 'GLOBAL' : fallbackZone;
      // reasonCode 固定 RC_STACK_INFRA；reasonText 按三种池模式如实说明取片来源与原路归还规则。
      const decision: AllocDecision = {
        targetZoneId: zoneIdForBlock,
        lifeClassUsed: 'UNKNOWN',
        reasonCode: 'RC_STACK_INFRA',
        reasonText: poolMode === 'G3_QUOTA'
          ? `栈通道从各区私有池临时借用 ${npages} 片，释放原路归还`
          : poolMode === 'GLOBAL'
            ? `栈通道从公共池领 ${npages} 片标全局混放占用`
            : `栈通道从公共池领 ${npages} 片归入回退区 ${fallbackZone}`,
        zoneScores: {},
        requestPageMerge: false,
      };
      // 池内 allocStackFrames：G3 跨区从 privateFreePfns 并集借片并记 infraOriginZone，非 G3 从公共池取最小 PFN。
      const pfns = this.pool.allocStackFrames(npages, fallbackZone);
      if (!pfns) {
        // 栈片源不足交外层 pendingSpawnQueue / SPAWN_STACK_RETRY 固定间隔重试，本层不自行睡眠重试。
        decision.reasonCode = 'RC_STARVE_FAIL';
        decision.reasonText = `基础设施栈片源不足（需 ${npages} 片），交栈创建固定重试`;
        return { ok: false, blockId: -1, zoneId: null, decision };
      }
      // 内核栈映射在 KERNEL 表，用户栈映射在发起进程 PROCESS 私有表；页表与业务私有块隔离。
      const mappingScope: BlockRecord['mappingScope'] = isKernelStack ? 'KERNEL' : 'PROCESS';
      const b = this.buildFrameGroupBlock(req, pfns, mappingScope, zoneIdForBlock, isKernelStack, isKernelStack);
      if (!b) {
        decision.reasonCode = 'RC_STARVE_FAIL';
        decision.reasonText = '栈虚拟页号分配失败';
        return { ok: false, blockId: -1, zoneId: null, decision };
      }
      return { ok: true, blockId: b.blockId, zoneId: zoneIdForBlock, decision };
    }

    // 2. 内核非栈缓冲：固定路由 fallbackZoneId，Frame-Group 独占组（§6.2 铁律优先）
    // 内核缓冲生命周期由页缓存 LRU 与锚点关闭规则管理，不走寿命推断；独占整片组保证块释放即整片归还。
    if (req.channel === 'KERNEL_BUFFER' || req.isKernelOwned) {
      const zoneIdForBlock: ZoneId = poolMode === 'GLOBAL' ? 'GLOBAL' : fallbackZone;
      const npages = Math.ceil(req.sizeBytes / PAGE_SIZE);
      const decision: AllocDecision = {
        targetZoneId: zoneIdForBlock,
        lifeClassUsed: 'UNKNOWN',
        reasonCode: 'RC_KERNEL_CACHE',
        reasonText: `内核缓冲路由至回退区 ${zoneIdForBlock}（Frame-Group ${npages} 片）`,
        zoneScores: {},
        requestPageMerge: false,
      };
      return this.allocExclusiveGroupWithRescue(req, zoneIdForBlock, npages, 'KERNEL', decision, skipKseDebtCharge);
    }

    // 3. 业务用户对象（含共享对象）：寿命分区模式与 GLOBAL 三模式分流
    const reqKind: PageKind = req.isShared ? 'USER_SHARED' : 'USER_PRIVATE';
    // <=2048B 才进多槽 Slab 页，>2048B 走独占整片组；共享对象即使小对象也走共享 Slab 页并映射到 KERNEL_SHARED。
    const isSlab = req.sizeBytes <= 2048;
    const mappingScope: BlockRecord['mappingScope'] = req.isShared ? 'KERNEL_SHARED' : 'PROCESS';
    let decision: AllocDecision;
    let zoneIdForBlock: ZoneId;
    let lifeClass: LifeClass;

    if (poolMode === 'GLOBAL') {
      // G1/G2/G6 全局混放基线不做寿命推断：lifeClass 固定 UNKNOWN 占位、目标区记 'GLOBAL'。
      lifeClass = 'UNKNOWN';
      zoneIdForBlock = 'GLOBAL';
      decision = {
        targetZoneId: 'GLOBAL', lifeClassUsed: 'UNKNOWN', reasonCode: 'RC_UNKNOWN_NORMAL',
        reasonText: '全局混放模式按专用规则选页（不走寿命打分）', zoneScores: {}, requestPageMerge: false,
      };
    } else {
      // 分区策略把选区完全委托给注入的 decideAllocation（普通组为 PolicyEngine.selectZone，特殊覆盖组由外部注入）。
      const resolved = this.resolveTargetZone(req);
      decision = resolved.decision;
      zoneIdForBlock = resolved.zoneId;
      // 寿命档单源铁律：选页过滤、第一键 UNKNOWN 判断与新建页 pageLifeClass 全部只用这一次 decision.lifeClassUsed。
      // 内存层绝不自行再调推断器重算寿命，否则覆盖组会出现“块按意图档进区、新页却写成 UNKNOWN”的自相矛盾。
      lifeClass = decision.lifeClassUsed;
    }

    if (!isSlab) {
      const npages = Math.ceil(req.sizeBytes / PAGE_SIZE);
      return this.allocExclusiveGroupWithRescue(req, zoneIdForBlock, npages, mappingScope, decision, skipKseDebtCharge);
    }

    const slotSize = slotSizeFor(req.sizeBytes);
    const switches = this.deps.getPolicySwitches();
    const candidatePages: SlabPageInfo[] = [];
    if (poolMode === 'GLOBAL') {
      // GLOBAL 模式从全局同尺寸档索引取候选，只做槽宽、类别、进程纯度与未满检查，不看寿命与区边界。
      const pfnSet = this.globalSlabBySlotSize.get(slotSize);
      if (pfnSet) {
        for (const pfn of pfnSet) {
          const page = this.slabPages.get(pfn);
          if (page && isPageCompatibleForRequest(page, req, reqKind, slotSize)) candidatePages.push(page);
        }
      }
    } else {
      // 分区/G3 严格只在目标区本区内找同尺寸档页：绝不跨寿命区混填空槽，保证寿命区隔离的因果实验语义。
      const zIdx = findZoneIndex(this.zones, zoneIdForBlock);
      const zone = zIdx >= 0 ? this.zones[zIdx]! : undefined;
      const pfnSet = zone?.slabPagesByClass.get(slotSize);
      if (pfnSet) {
        const pages: SlabPageInfo[] = [];
        for (const pfn of pfnSet) {
          const page = this.slabPages.get(pfn);
          if (page) pages.push(page);
        }
        // 四档寿命（含 UNKNOWN）一律做 pageLifeClass === lifeClass 硬过滤，杜绝未学清样本污染已知寿命档页面。
        for (const page of filterLifetimeCandidates(pages, req, slotSize, reqKind, lifeClass)) {
          candidatePages.push(page);
        }
      }
    }

    let chosenPage: SlabPageInfo | null = null;
    if (poolMode === 'GLOBAL') {
      if (this.globalMode === 'SITE') {
        // G6 独立三步：先同 allocSiteId 最佳适应，未命中再全局最佳适应（跨站点混填）。
        const g6 = pickG6Page(candidatePages, req, switches.enable_context_cluster);
        chosenPage = g6.page;
        if (chosenPage) {
          decision.reasonCode = g6.siteHit ? 'RC_LIFE_SITE_PAGE' : 'RC_UNKNOWN_NORMAL';
          decision.reasonText = g6.siteHit
            ? 'G6 同 allocSiteId 聚簇页命中（剩余空槽最少优先）'
            : 'G6 跨站点全局最佳适应填页';
        }
      } else if (this.globalMode === 'BF') {
        // G2 最佳适应：剩余空槽最少、再最小 pfn，不看站点与寿命。
        chosenPage = pickBestFitPage(candidatePages);
        if (chosenPage) {
          decision.reasonCode = 'RC_LIFE_ZONE_PARTIAL';
          decision.reasonText = 'G2 最佳适应：选剩余空槽最少的兼容未满页';
        }
      } else if (this.globalMode === 'WF') {
        // 最坏适应：反过来保留最大剩余空洞，优先选最空的兼容页；高碎片是该算法的
        // 真实代价，用于和 Best Fit 的“尽量填满一页”形成方向相反的对照。
        chosenPage = pickWorstFitPage(candidatePages);
        if (chosenPage) {
          decision.reasonCode = 'RC_LIFE_ZONE_PARTIAL';
          decision.reasonText = 'C2 最坏适应：选剩余空槽最多（最空）的兼容未满页';
        }
      } else if (this.globalMode === 'NF') {
        // 循环首次适应必须从这里维护的环形游标继续扫描，不能退化成每轮从 PFN 0 开始的 FF。
        // 纯函数会从候选集中找游标之后最近的一页，并返回“所选页后一格”供下次使用。
        const next = pickNextFitPage(candidatePages, this.nextFitCursor, this.totalFrames);
        chosenPage = next.page;
        if (chosenPage) {
          this.nextFitCursor = next.nextCursor;
          decision.reasonCode = 'RC_LIFE_ZONE_PARTIAL';
          decision.reasonText = `C1 循环首次适应：绕环命中兼容页，下一轮从游标 ${next.nextCursor} 继续`;
        }
      } else if (this.globalMode === 'QF') {
        // Quick Fit 的精确尺寸桶已由 globalSlabBySlotSize 完成；这里再把该桶最近新开
        // 或最近释放出空槽的页栈交给纯函数，按 LIFO 复用热页而非退化成最小 pfn 的 FF。
        chosenPage = pickQuickFitPage(candidatePages, this.quickFitRecentPfns.get(slotSize) ?? []);
        if (chosenPage) {
          decision.reasonCode = 'RC_LIFE_ZONE_PARTIAL';
          decision.reasonText = `C3 快速适应：在 ${slotSize}B 精确尺寸桶内优先复用最近释放/新开的兼容页`;
        }
      } else {
        // G1 首次适应：最小 PFN 的兼容未满页。
        chosenPage = pickFirstFitPage(candidatePages);
        if (chosenPage) {
          decision.reasonCode = 'RC_LIFE_ZONE_PARTIAL';
          decision.reasonText = 'G1 首次适应：选最小 PFN 的兼容未满页';
        }
      }
    } else {
      // 分区/G3 三键字典序选页：同站点聚簇（开关开且非 UNKNOWN）→ 剩余空槽最少 → 最小 pfn。
      const pick = pickLifetimePage(candidatePages, req, lifeClass, switches.enable_context_cluster);
      if (pick) {
        chosenPage = pick.page;
        // reasonCode 与真实命中依据对齐：站点键命中、UNKNOWN 中性页、普通寿命档未满页分别对应不同原因码。
        if (pick.siteKeyHit) {
          decision.reasonCode = 'RC_LIFE_SITE_PAGE';
          decision.reasonText = `寿命档 ${lifeClass} 区内命中同站点聚簇未满页`;
        } else if (lifeClass === 'UNKNOWN') {
          decision.reasonCode = 'RC_UNKNOWN_NORMAL';
          decision.reasonText = '寿命 UNKNOWN 进入本区中性未满页';
        } else {
          decision.reasonCode = 'RC_LIFE_ZONE_PARTIAL';
          decision.reasonText = `寿命档 ${lifeClass} 本区内最佳适应未满页`;
        }
      }
    }

    if (chosenPage) {
      // 命中已有未满页只改页内槽位与 PTE.refCount，不触发物理池 grow/shrink（计数层 n_z 与 f 均不变）。
      const blockId = this.placeBlockInSlabPage(chosenPage, req, zoneIdForBlock, slotSize, false, -1);
      return { ok: true, blockId, zoneId: zoneIdForBlock, decision };
    }

    // 无兼容未满页，需领新物理片建 Slab 页
    let rescued = false;
    if (this.pool.availablePoolSize(zoneIdForBlock) < 1) {
      // G3 下 availablePoolSize 看本区私有空闲池，救急也只能在本区腾片；G4 看公共 FreePool。
      rescued = this.runRescueChain(zoneIdForBlock, 1, req.kseId, skipKseDebtCharge);
    }
    if (this.pool.availablePoolSize(zoneIdForBlock) < 1) {
      decision.reasonCode = 'RC_STARVE_FAIL';
      decision.reasonText = `目标池 ${zoneIdForBlock} 无可用空闲片且救急无效，OOM 交重试`;
      return { ok: false, blockId: -1, zoneId: null, decision };
    }

    // takeFrameFromPool 原子完成“来源空闲池移除 + owner 改写 + ownedPfns 加入”（GLOBAL 模式标 owner=-2 不入 ownedPfns）。
    // 仅 GLOBAL/Next Fit 把游标传入池：它从游标处环回领取第一片空框，和半满页搜索保持同一算法语义。
    const nextFitBeforeTake = this.nextFitCursor;
    const useNextFitCursor = poolMode === 'GLOBAL' && this.globalMode === 'NF';
    const pfn = this.pool.takeFrameFromPool(zoneIdForBlock, useNextFitCursor ? nextFitBeforeTake : undefined);
    if (pfn === null) {
      decision.reasonCode = 'RC_STARVE_FAIL';
      decision.reasonText = '领片时来源池耗尽';
      return { ok: false, blockId: -1, zoneId: null, decision };
    }
    // Next Fit 新建页也属于一次实际放置，因此游标同样推进到该物理页的后一格；
    // 若只在复用半满页时推进，长时间新建单槽页会把游标错误地留在旧位置。
    if (poolMode === 'GLOBAL' && this.globalMode === 'NF') {
      this.nextFitCursor = (pfn + 1) % this.totalFrames;
    }

    // 共享页 ownerPid 固定 -1（不绑定单一进程），私有页绑定本进程 PID 保证整页进程纯度。
    const ownerPid = reqKind === 'USER_SHARED' ? -1 : req.pid;
    const page: SlabPageInfo = {
      pfn,
      ownerZone: poolMode === 'GLOBAL' ? 'GLOBAL' : zoneIdForBlock,
      ownerPid,
      isSharedPage: reqKind === 'USER_SHARED',
      pageKind: reqKind,
      slotSize,
      totalSlots: totalSlotsForSlotSize(slotSize),
      liveSlots: 0,
      pinnedSlotCount: 0,
      slotBlocks: new Int32Array(totalSlotsForSlotSize(slotSize)),
      clusterSiteId: req.allocSiteId,
      // 新建页寿命档写入单一来源 lifeClass；GLOBAL 模式仅占位为 UNKNOWN 不作过滤依据。
      pageLifeClass: poolMode === 'GLOBAL' ? 'UNKNOWN' : lifeClass,
      lastTouchTick: req.tick,
    };
    // 先登记主表与尺寸档索引，后续若 vpn 分配失败再走完整回滚，保证中途失败不留半成品索引或孤儿物理片。
    this.slabPages.set(pfn, page);
    let globalSizeSet = this.globalSlabBySlotSize.get(slotSize);
    if (!globalSizeSet) {
      globalSizeSet = new Set<number>();
      this.globalSlabBySlotSize.set(slotSize, globalSizeSet);
    }
    globalSizeSet.add(pfn);
    const zIdx = findZoneIndex(this.zones, page.ownerZone);
    if (zIdx >= 0) indexSlabPage(this.zones[zIdx]!, page);

    // 新页建映射：vpn 在页建立时分配一次，首槽放入后 PTE.refCount 为 1
    // 一个物理 Slab 页在对应映射表中只占一个 vpn，页内不同槽共享同一 vpn、靠 VA 页内偏移区分，满足“一块一页映射、无页别名”。
    const table = page.pageKind === 'USER_SHARED' ? this.sharedMappingTable : page.pageKind === 'KERNEL' ? this.kernelMappingTable : this.privateTableView(ownerPid);
    const vpn = allocateVpnSegment(table, 1);
    if (vpn === null) {
      // vpn 耗尽回滚全部账本：删主表、清全局尺寸集合、摘除区索引与 ownedPfns，最后按 poolMode 归还物理片。
      this.slabPages.delete(pfn);
      this.globalSlabBySlotSize.get(slotSize)?.delete(pfn);
      if (zIdx >= 0) {
        unindexSlabPage(this.zones[zIdx]!, page);
        this.zones[zIdx]!.ownedPfns.delete(pfn);
      }
      this.pool.returnNonStackFrame(pfn);
      // 建页事务整体回滚时也回滚 Next Fit 游标，避免失败申请改变后续成功申请的选址。
      if (useNextFitCursor) this.nextFitCursor = nextFitBeforeTake;
      decision.reasonCode = 'RC_STARVE_FAIL';
      decision.reasonText = '虚拟页号 vpn 号段耗尽';
      return { ok: false, blockId: -1, zoneId: null, decision };
    }
    setPageMapping(table, vpn, pfn, 1, page.ownerZone);

    // 按优先级标记决策原因：救急成功（RC_DEFRAG_RESCUE）优先于普通新页原因，便于实验观察缺片自救贡献。
    if (rescued) {
      decision.reasonCode = 'RC_DEFRAG_RESCUE';
      decision.reasonText = '空闲片不足经页缓存回收/合并腾空救急后领新片成功';
    } else if (poolMode === 'GLOBAL') {
      decision.reasonCode = 'RC_UNKNOWN_NORMAL';
      decision.reasonText = '全局模式领新片建 Slab 页';
    } else if (lifeClass === 'UNKNOWN') {
      decision.reasonCode = 'RC_UNKNOWN_NORMAL';
      decision.reasonText = `寿命 UNKNOWN 在 ${zoneIdForBlock} 领新中性页`;
    } else {
      decision.reasonCode = 'RC_LIFE_ZONE_NEW';
      decision.reasonText = `寿命档 ${lifeClass} 在 ${zoneIdForBlock} 领新片建页`;
    }

    // 新页映射已预置 refCount=1，故 isNewPage 传 true 时 placeBlockInSlabPage 不再重复 +1。
    const blockId = this.placeBlockInSlabPage(page, req, page.ownerZone, slotSize, true, vpn);
    return { ok: true, blockId, zoneId: page.ownerZone, decision };
  }

  private resolveTargetZone(req: KernelAllocRequest): { zoneId: ZoneId; decision: AllocDecision } {
    // 调用外部注入策略并浅拷贝决策与 zoneScores，避免后续修正 reasonCode 时污染策略层共享对象。
    const raw = this.deps.decideAllocation(req, this.getZoneSummaries(), this.buildPressureView());
    const decision: AllocDecision = { ...raw, zoneScores: { ...(raw.zoneScores ?? {}) } };
    let zIdx = findZoneIndex(this.zones, decision.targetZoneId);
    if (zIdx < 0) {
      // 防御非法/跨 K 区名：回退到配置 fallback 区（再兜底 0 号区）并改写 targetZoneId，防止后续取 undefined 区崩溃。
      const fb = findZoneIndex(this.zones, this.deps.fallbackZoneId);
      zIdx = fb >= 0 ? fb : 0;
      decision.targetZoneId = this.zones[zIdx]!.cfg.id;
    }
    return { zoneId: decision.targetZoneId, decision };
  }

  private buildPressureView(): GlobalPressureView {
    const freePoolFrames = this.pool.freeFrames.size;
    return {
      freePoolFrames,
      freePoolPermille: Math.floor((freePoolFrames * 1000) / this.totalFrames),
      cpuBusyPermille: this.cpuBusyPermille,
      // 从未整理过视为已间隔 currentTick+200，确保开局首次需要整理时冷却判断天然放行。
      ticksSinceLastCompact: this.lastCompactAnyTick < 0 ? this.currentTick + 200 : this.currentTick - this.lastCompactAnyTick,
      tick: this.currentTick,
    };
  }

  /**
   * 把指定 Slab 页移动到 Quick Fit 对应尺寸桶栈顶。
   *
   * 只有 GLOBAL + QF 才维护该辅助状态；其它策略调用是空操作，确保经典基线不被
   * 隐式改动。同页重复释放时先删除旧位置再压栈，从而避免同一 PFN 占多个栈项。
   */
  private touchQuickFitRecentPage(page: SlabPageInfo): void {
    if (this.pool.poolMode !== 'GLOBAL' || this.globalMode !== 'QF') return;
    let stack = this.quickFitRecentPfns.get(page.slotSize);
    if (!stack) {
      stack = [];
      this.quickFitRecentPfns.set(page.slotSize, stack);
    }
    const oldIndex = stack.indexOf(page.pfn);
    if (oldIndex >= 0) stack.splice(oldIndex, 1);
    stack.push(page.pfn);
  }

  // 从 QF 热页栈精准移除已满或已回收页；桶空时顺手删除键，避免长期积累空数组。
  private removeQuickFitRecentPage(page: SlabPageInfo): void {
    const stack = this.quickFitRecentPfns.get(page.slotSize);
    if (!stack) return;
    const index = stack.indexOf(page.pfn);
    if (index >= 0) stack.splice(index, 1);
    if (stack.length === 0) this.quickFitRecentPfns.delete(page.slotSize);
  }

  private placeBlockInSlabPage(
    page: SlabPageInfo,
    req: KernelAllocRequest,
    zoneIdForBlock: ZoneId,
    slotSize: number,
    isNewPage: boolean,
    knownVpn: number,
  ): number {
    const table = this.tableForSlabPage(page);
    let vpn = knownVpn >= 0 ? knownVpn : table.pfnToVpn.get(page.pfn);
    if (vpn === undefined) {
      // 正常非空页必有映射；防御性兜底分配 vpn 时先以 refCount=0 建项，由本函数统一维护到 1。
      const allocated = allocateVpnSegment(table, 1);
      if (allocated === null) throw new Error('页表 vpn 分配失败');
      vpn = allocated;
      setPageMapping(table, vpn, page.pfn, 0, page.ownerZone);
    }
    const pte = table.pageTable.get(vpn)!;
    const slotIndex = findFirstFreeSlot(page);

    const blockId = this.nextBlockId++;
    const b: BlockRecord = {
      blockId,
      // 共享块 ownerPidForMapping 记录创建属主 pid 仅作参考（权限看持有标签），页映射仍统一走 KERNEL_SHARED。
      ownerPidForMapping: page.isSharedPage ? req.pid : page.ownerPid,
      mappingScope: page.isSharedPage ? 'KERNEL_SHARED' : 'PROCESS',
      creatorKseId: req.kseId,
      creatorUtid: req.creatorUtid,
      handleHolders: new Set<string>(),
      sizeBytes: req.sizeBytes,
      isSlabSlot: true,
      slotSize,
      slotIndex,
      // 标准槽虚拟地址 = vpn*4096 + slotIndex*slotSize；代入 MMU 公式精确落到 pfn*4096 + slotIndex*slotSize。
      vaddr: vpn * PAGE_SIZE + slotIndex * slotSize,
      pfns: [page.pfn],
      vpnBase: vpn,
      vpnCount: 1,
      zoneId: zoneIdForBlock,
      isShared: page.isSharedPage,
      isKernelOwned: false,
      isKernelStack: false,
      channel: req.channel,
      dmaPinCount: 0,
      pendingExitReclaim: false,
      // 句柄 refCount 初始 1（随后 setSoleHolder 再确认一次），它与 PTE.refCount（页内活槽数）是两套独立概念。
      refCount: 1,
      allocTick: req.tick,
      lastTouchTick: req.tick,
      anchor: req.anchor,
      allocSiteId: req.allocSiteId,
      freed: false,
    };
    // 同步写入页槽数组、页活槽计数；新建页 PTE.refCount 已是 1 故只在非新建页（既有页加槽）时 +1。
    page.slotBlocks[slotIndex] = blockId;
    page.liveSlots += 1;
    page.lastTouchTick = req.tick;
    if (this.pool.poolMode === 'GLOBAL' && this.globalMode === 'QF') {
      if (page.liveSlots >= page.totalSlots) {
        // 满页不再拥有可复用空槽，必须立刻离开热页栈，防止后续请求反复跳过它。
        this.removeQuickFitRecentPage(page);
      } else if (isNewPage) {
        // 新建页刚出现空槽，作为该尺寸桶最新热页放到栈顶；后续 QF 请求会继续填它。
        this.touchQuickFitRecentPage(page);
      }
    }
    if (!isNewPage) pte.refCount += 1;
    const zIdx = findZoneIndex(this.zones, page.ownerZone);
    // 放槽后页可能从 1 槽变满或仍保持部分占用，同步站点未满页索引。
    if (zIdx >= 0) syncSlabPartialSite(this.zones[zIdx]!, page);
    this.registerAliveBlock(b, this.initialHolderTag(req, false, false), req.pid);
    // 只对业务用户块发 ALLOC 监控事件：内核栈、用户栈和内核缓冲不进入策略层寿命学习样本。
    if (isBusinessUserBlock(b)) {
      this.deps.emitMonitorEvent({
        type: 'ALLOC', blockId, pid: req.pid, ownerKseId: req.kseId, sizeBytes: req.sizeBytes,
        allocSiteId: req.allocSiteId, isShared: b.isShared, isKernelOwned: b.isKernelOwned, tick: req.tick,
      });
    }
    return blockId;
  }

  private allocExclusiveGroupWithRescue(
    req: KernelAllocRequest,
    targetZone: ZoneId,
    npages: number,
    mappingScope: BlockRecord['mappingScope'],
    decision: AllocDecision,
    skipKseDebtCharge: boolean,
  ): AllocOutcome {
    let rescued = false;
    // 可用片不足 npages 时先走救急链；救急后仍不足才判 OOM，保持各策略相同的缺片自救机会。
    if (this.pool.availablePoolSize(targetZone) < npages) {
      rescued = this.runRescueChain(targetZone, npages, req.kseId, skipKseDebtCharge);
    }
    if (this.pool.availablePoolSize(targetZone) < npages) {
      decision.reasonCode = 'RC_STARVE_FAIL';
      decision.reasonText = `独占组需 ${npages} 片，目标池可用不足且救急无效，OOM`;
      return { ok: false, blockId: -1, zoneId: null, decision };
    }
    // 连续调用 takeFrameFromPool 领离散物理片：物理 PFN 无需连续，后续靠连续虚拟页段映射成连续字节流。
    const useNextFitCursor = this.pool.poolMode === 'GLOBAL' && this.globalMode === 'NF';
    const nextFitBeforeTake = this.nextFitCursor;
    const pfns: number[] = [];
    for (let i = 0; i < npages; i += 1) {
      const pfn = this.pool.takeFrameFromPool(targetZone, useNextFitCursor ? this.nextFitCursor : undefined);
      if (pfn === null) break;
      pfns.push(pfn);
      // 多片组逐片沿环前进，等价于连续执行 npages 次 Next Fit 放置。
      if (useNextFitCursor) this.nextFitCursor = (pfn + 1) % this.totalFrames;
    }
    if (pfns.length < npages) {
      // 领片中途若意外耗尽则把已领到的片全数退回池中，保证分配原子性（要么整组成功要么一片不占）。
      for (const pfn of pfns) this.pool.returnNonStackFrame(pfn);
      if (useNextFitCursor) this.nextFitCursor = nextFitBeforeTake;
      decision.reasonCode = 'RC_STARVE_FAIL';
      decision.reasonText = '独占组领片过程中片源耗尽';
      return { ok: false, blockId: -1, zoneId: null, decision };
    }

    const zoneIdForBlock: ZoneId = this.pool.poolMode === 'GLOBAL' ? 'GLOBAL' : targetZone;
    const b = this.buildFrameGroupBlock(req, pfns, mappingScope, zoneIdForBlock, mappingScope === 'KERNEL', false);
    if (!b) {
      // buildFrameGroupBlock 内部在 vpn 段分配失败时已自行归还物理片，这里直接返回失败即可，不可二次归还。
      if (useNextFitCursor) this.nextFitCursor = nextFitBeforeTake;
      decision.reasonCode = 'RC_STARVE_FAIL';
      decision.reasonText = '虚拟页号连续段不足';
      return { ok: false, blockId: -1, zoneId: null, decision };
    }
    if (rescued) {
      decision.reasonCode = 'RC_DEFRAG_RESCUE';
      decision.reasonText = '空闲片不足经页缓存回收/合并腾空救急后分配独占组成功';
    }
    return { ok: true, blockId: b.blockId, zoneId: zoneIdForBlock, decision };
  }

  private buildFrameGroupBlock(
    req: KernelAllocRequest,
    pfns: number[],
    mappingScope: BlockRecord['mappingScope'],
    zoneIdForBlock: ZoneId,
    isKernelOwned: boolean,
    isKernelStack: boolean,
  ): BlockRecord | null {
    const npages = pfns.length;
    const table = this.tableForMappingScope(mappingScope, req.pid);
    // 在对应映射表中分配最低一段连续 npages 个空闲 vpn：物理离散但虚拟连续，满足大对象连续地址访问。
    const vpnBase = allocateVpnSegment(table, npages);
    if (vpnBase === null) {
      // vpn 连续段不足时逐片归还：栈片走 returnStackFrame 按 infraOriginZone 回原私有池，非栈走普通归还。
      const isStackBlock = req.channel === 'USER_STACK' || req.channel === 'KERNEL_STACK';
      for (const pfn of pfns) {
        if (isStackBlock) this.pool.returnStackFrame(pfn);
        else this.pool.returnNonStackFrame(pfn);
      }
      return null;
    }
    for (let i = 0; i < npages; i += 1) {
      // PTE.zoneTag 记录该物理片实际归属：G3 栈片 owner 是来源区索引，故 zoneTag 用 zones[owner] 而非目标回退区名。
      const tag: ZoneId = this.pool.poolMode === 'GLOBAL' ? 'GLOBAL' : (this.zones[this.owner[pfns[i]!]!]?.cfg.id ?? zoneIdForBlock);
      setPageMapping(table, vpnBase + i, pfns[i]!, 1, tag);
    }
    const blockId = this.nextBlockId++;
    const b: BlockRecord = {
      blockId,
      // 内核映射的块 ownerPidForMapping 记 0 作占位；用户栈私有映射记真实 req.pid 供退出清理与权限判定。
      ownerPidForMapping: mappingScope === 'KERNEL' ? 0 : req.pid,
      mappingScope,
      creatorKseId: req.kseId,
      creatorUtid: req.creatorUtid,
      handleHolders: new Set<string>(),
      sizeBytes: req.sizeBytes,
      isSlabSlot: false,
      // 独占组 slotSize 字段记录整组物理跨度 npages*4096；vaddr 页对齐故等于 vpnBase*4096。
      slotSize: npages * PAGE_SIZE,
      slotIndex: 0,
      vaddr: vpnBase * PAGE_SIZE,
      pfns: [...pfns],
      vpnBase,
      vpnCount: npages,
      zoneId: zoneIdForBlock,
      isShared: mappingScope === 'KERNEL_SHARED',
      isKernelOwned: mappingScope === 'KERNEL' ? true : isKernelOwned,
      isKernelStack,
      channel: req.channel,
      dmaPinCount: 0,
      pendingExitReclaim: false,
      refCount: 1,
      allocTick: req.tick,
      lastTouchTick: req.tick,
      anchor: req.anchor,
      allocSiteId: req.allocSiteId,
      freed: false,
    };
    this.registerAliveBlock(b, this.initialHolderTag(req, b.isKernelOwned, isKernelStack), req.pid);
    // 仅业务大对象发 ALLOC 学习事件；栈与内核缓冲不进入寿命画像，防止策略淘汰节奏被学成业务寿命。
    if (isBusinessUserBlock(b)) {
      this.deps.emitMonitorEvent({
        type: 'ALLOC', blockId, pid: req.pid, ownerKseId: req.kseId, sizeBytes: req.sizeBytes,
        allocSiteId: req.allocSiteId, isShared: b.isShared, isKernelOwned: b.isKernelOwned, tick: req.tick,
      });
    }
    return b;
  }

  // ---------- 6.4 缺片救急与两阶段合并腾空 ----------

  private runRescueChain(targetZone: ZoneId, neededFrames: number, callerKseId: number, skipKseDebtCharge: boolean): boolean {
    let attempted = false;
    const switches = this.deps.getPolicySwitches();
    const anchorEnabled = switches.enable_anchor_bind || this.deps.isAnchorReclaimEnabled();

    // 第 1 步：页缓存按需 LRU（仅通过注入回调，B 绝不遍历/删除 A 的 pageCache）
    // 职责边界铁律：页缓存索引表归 A 的 devices.ts 唯一持有，A 在回调内“先删索引再调 kernelFreeInternal”杜绝 UAF。
    if (anchorEnabled) {
      let guard = 0;
      while (this.pool.availablePoolSize(targetZone) < neededFrames && guard < 128) {
        guard += 1;
        const missing = neededFrames - this.pool.availablePoolSize(targetZone);
        const before = this.pool.availablePoolSize(targetZone);
        attempted = true;
        this.deps.reclaimCleanPageCache(missing);
        const after = this.pool.availablePoolSize(targetZone);
        if (after <= before) break; // 本区可用片无增长立即停，防死循环
      }
    }

    // 第 2 步：合并腾空（G1/G2 enable_compaction=false 自动跳过）
    if (this.pool.availablePoolSize(targetZone) < neededFrames && switches.enable_compaction) {
      attempted = true;
      // G3 业务缺片只允许在本区私有配额范围内腾片，严禁跨区借用邻区空闲；G4/G6 可跨全区公共池整理。
      const compactTarget: ZoneId | 'ALL' = this.pool.poolMode === 'G3_QUOTA' ? targetZone : 'ALL';
      this.runCompactInternal(compactTarget, 16, callerKseId, true, skipKseDebtCharge);
    }
    return attempted;
  }

  private runCompactInternal(
    targetZone: ZoneId | 'ALL',
    maxReclaimPages: number,
    callerKseId: number,
    isEmergency: boolean,
    skipKseDebtCharge: boolean,
  ): CompactReport {
    // 全局混放池（G6）走全局分支：忽略寿命区与寿命档限制；非全局池严格按传入目标区整理。
    const isGlobalBranch = this.pool.poolMode === 'GLOBAL';
    const switches = this.deps.getPolicySwitches();
    const result = executeTwoPhaseCompaction({
      // 注入上下文回调而非让 defrag.ts 反向 import 管理器，保持算法模块纯净可测。
      slabPages: this.slabPages,
      getPrivateTable: (pid: number) => this.privateTableView(pid),
      getBlock: (blockId: number) => this.blocks.get(blockId),
      syncPartialIndex: (page: SlabPageInfo) => {
        const zIdx = findZoneIndex(this.zones, page.ownerZone);
        if (zIdx >= 0) syncSlabPartialSite(this.zones[zIdx]!, page);
      },
      recycleEmptyPage: (page: SlabPageInfo) => this.recycleIfPageEmpty(page),
      tick: this.currentTick,
    }, {
      targetZone: isGlobalBranch ? 'ALL' : targetZone,
      maxReclaimPages,
      isGlobalBranch,
      enableCluster: isGlobalBranch ? switches.enable_context_cluster : true,
    });

    // 真实 CPU 扣费模型：每搬移 1 个槽计 2 个模拟 CPU tick；即使没有腾出整页，搬过的槽也如实计费。
    const costTicks = 2 * result.movedSlots;
    this.movedSlotsTotal += result.movedSlots;
    this.compactCpuTicksSpent += costTicks;
    this.compactionDebtTicksTotal += costTicks;
    this.lastCompactAnyTick = this.currentTick;
    // 紧急与否都按同一公式计费（紧急允许破冷却触发，但成本不打折）；保留参数用于接口契约兼容。
    void isEmergency;

    if (costTicks > 0 && this.debtHooks) {
      // skipKseDebtCharge=true 用于世界逻辑任务代表 KSE：该 KSE 永不参与调度，给它记余额会永远还不掉；
      // 因此跳过单个 KSE 余额扣账，但 addKernelDebtTotal 无条件累加，保证全局债务总账不凭空漏记成本。
      if (!skipKseDebtCharge) this.debtHooks.chargeKseDebt(callerKseId, costTicks);
      this.debtHooks.addKernelDebtTotal(costTicks);
    }
    return { movedSlots: result.movedSlots, reclaimedPages: result.reclaimedPages, cpuTicksSpent: costTicks };
  }

  // 对外 compact 接口（供 kreclaimd 后台非紧急整理调用）：不跳过调用 KSE 的债务记账，谁执行整理谁承担 CPU 代价。
  compact(targetZone: ZoneId | 'ALL', maxReclaimPages: number, callerKseId: number, isEmergency: boolean): CompactReport {
    return this.runCompactInternal(targetZone, maxReclaimPages, callerKseId, isEmergency, false);
  }

  // ---------- 释放、回收、DMA 与退出清理 ----------

  private recycleIfPageEmpty(page: SlabPageInfo): void {
    // 空页回收铁律守卫：只有 liveSlots===0 且仍在主表中才执行；幂等防止重复回收同一片。
    // 只要页内还有 1 个活槽（PTE.refCount>0）就绝不删 PTE、绝不删反查、绝不归还物理片。
    if (page.liveSlots !== 0 || !this.slabPages.has(page.pfn)) return;
    // QF 热页栈不得保留已归还物理片的陈旧 PFN；先从桶中精确删除，再做后续解绑。
    this.removeQuickFitRecentPage(page);
    const table = this.tableForSlabPage(page);
    const vpn = table.pfnToVpn.get(page.pfn);
    // 物理片归还前必须先完成 ① 删正向 PTE、删反向 pfnToVpn、归还 vpn 位图位，绝不留幽灵 PTE 指向空闲片。
    if (vpn !== undefined) {
      table.pageTable.delete(vpn);
      table.pfnToVpn.delete(page.pfn);
      releaseVpnSegment(table, vpn, 1);
    } else {
      table.pfnToVpn.delete(page.pfn);
    }

    // ② 从寿命区索引、ownedPfns、Slab 主表与全局尺寸档集合摘除该页，销毁空页元数据。
    const zIdx = findZoneIndex(this.zones, page.ownerZone);
    if (zIdx >= 0) {
      unindexSlabPage(this.zones[zIdx]!, page);
      this.zones[zIdx]!.ownedPfns.delete(page.pfn);
    }
    this.slabPages.delete(page.pfn);
    const globalSet = this.globalSlabBySlotSize.get(page.slotSize);
    if (globalSet) {
      globalSet.delete(page.pfn);
      if (globalSet.size === 0) this.globalSlabBySlotSize.delete(page.slotSize);
    }
    // ③ 指标分开计数：slabPagesRecycled 只要 Slab 页腾空退出占用态就 +1（含 G3 回私有池）；
    // pageRecycleCount 只在物理片真正进入公共 FreePool 时才由池内部 +1（G3 回私有池不加）。
    this.slabPagesRecycled += 1;
    // G3 下 returnNonStackFrame 保持 owner 为本区索引并把片移入 privateFreePfns；非 G3 设 owner=-1 回公共 FreePool。
    this.pool.returnNonStackFrame(page.pfn);
  }

  // 独占整片组释放：先解绑全部 vpn 的 PTE 与反查表并归还连续 vpn 段位图，再按栈/非栈分别原路还片。
  private recycleFrameGroupBlock(b: BlockRecord): void {
    const table = this.tableForMappingScope(b.mappingScope, b.ownerPidForMapping);
    for (let i = 0; i < b.vpnCount; i += 1) {
      table.pageTable.delete(b.vpnBase + i);
    }
    for (const pfn of b.pfns) table.pfnToVpn.delete(pfn);
    releaseVpnSegment(table, b.vpnBase, b.vpnCount);

    const isStackBlock = b.channel === 'USER_STACK' || b.channel === 'KERNEL_STACK';
    for (const pfn of b.pfns) {
      if (isStackBlock) this.pool.returnStackFrame(pfn);
      else this.pool.returnNonStackFrame(pfn);
    }
  }

  // 销毁进程私有页表：清空映射、反查与位图并归零延迟计数，置 isDestroyed 标记使后续 getProcessPageTable 能干净复用。
  private destroyPrivateHandle(handle: ProcessPageTableHandle): void {
    handle.pageTable.clear();
    handle.pfnToVpn.clear();
    handle.vpnBitmap.fill(0);
    handle.deferredMappingCount = 0;
    handle.isDestroyed = true;
  }

  private freeBlockInternal(blockId: number, tick: number, reason: FreeReason, mode: 'NORMAL' | 'DEFERRED_COMPLETE' = 'NORMAL'): boolean {
    this.noteTick(tick);
    // ① 幂等静默检查
    // 不存在或已释放直接返回 false 且完全不改状态：重复 free 不会二次扣减 liveSlots 或重复还片。
    const b = this.blocks.get(blockId);
    if (!b || b.freed) return false;
    // ② 已登记延迟回收幂等跳过
    // 正常模式下重复触发延迟回收直接返回，确保 deferredMappingCount 只加一次、持有者不被重复改换。
    if (mode === 'NORMAL' && b.pendingExitReclaim) return false;
    // ③ DMA 钉住转延迟回收
    if (mode === 'NORMAL' && b.dmaPinCount > 0) {
      // DMA 硬件仍按原物理地址读写：物理片与 PTE 全部保留不释放，只把所有权移交给内核延迟回收标签。
      this.setSoleHolder(b, 'KERNEL:DEFERRED_RECLAIM');
      b.pendingExitReclaim = true;
      // 从私有业务块索引与活跃栈保护索引中移出，避免进程退出或业务清理路径重复处理它（它已归延迟通道专管）。
      const pSet = this.privateBlocksByPid.get(b.ownerPidForMapping);
      if (pSet) {
        pSet.delete(blockId);
        if (pSet.size === 0) this.privateBlocksByPid.delete(b.ownerPidForMapping);
      }
      this.stackBlockIds.delete(blockId);
      this.deferredBlockIds.add(blockId);
      if (b.mappingScope === 'PROCESS') {
        // 私有延迟映射计数只在首次转延迟时 +1，并用 deferredProcessCounted 记录“已计过数”，供最终释放时精确减 1。
        const handle = this.getProcessPageTable(b.ownerPidForMapping);
        handle.deferredMappingCount += 1;
        this.deferredProcessCounted.add(blockId);
      }
      return false;
    }

    // ④ 正常完成释放分支
    const pid = b.ownerPidForMapping;
    const sizeBytes = b.sizeBytes;
    const allocTick = b.allocTick;
    // 从 holderBlocks 桶摘除并清空句柄持有集合：句柄 refCount 归 0、freed 置 true（注意不动 PTE.refCount 之外的共享映射计数逻辑）。
    for (const tag of b.handleHolders) {
      const bucket = this.holderBlocks.get(tag);
      if (bucket) {
        bucket.delete(blockId);
        if (bucket.size === 0) this.holderBlocks.delete(tag);
      }
    }
    b.handleHolders.clear();
    b.refCount = 0;
    b.freed = true;

    // 清理该块在各辅助索引中的登记，确保存活索引、栈索引、延迟索引都不含已释放块。
    const pSet = this.privateBlocksByPid.get(pid);
    if (pSet) {
      pSet.delete(blockId);
      if (pSet.size === 0) this.privateBlocksByPid.delete(pid);
    }
    this.stackBlockIds.delete(blockId);
    this.activeStackIds.delete(blockId);
    this.deferredBlockIds.delete(blockId);
    b.pendingExitReclaim = false;
    const wasDeferredCounted = this.deferredProcessCounted.delete(blockId);
    this.aliveBlockIds.delete(blockId);

    if (b.isSlabSlot) {
      const page = this.slabPages.get(b.pfns[0] ?? -1);
      if (page) {
        // Slab 槽释放：槽位置 0、liveSlots-1、PTE.refCount-1；三者保持严格相等（PTE.refCount === liveSlots）。
        page.slotBlocks[b.slotIndex] = 0;
        page.liveSlots -= 1;
        if (this.pool.poolMode === 'GLOBAL' && this.globalMode === 'QF' && page.liveSlots > 0) {
          // 释放使该页重新出现空槽，按 Quick Fit LIFO 规则放到对应尺寸桶最热端。
          this.touchQuickFitRecentPage(page);
        }
        const table = this.tableForSlabPage(page);
        const vpn = table.pfnToVpn.get(page.pfn);
        if (vpn !== undefined) {
          const pte = table.pageTable.get(vpn);
          if (pte) pte.refCount -= 1;
        }
        const zIdx = findZoneIndex(this.zones, page.ownerZone);
        if (zIdx >= 0) syncSlabPartialSite(this.zones[zIdx]!, page);
        // 只有整页 liveSlots 降为 0 才调用统一回收；此时 PTE.refCount 也恰为 0，解绑安全无残留。
        if (page.liveSlots === 0) this.recycleIfPageEmpty(page);
      }
    } else {
      this.recycleFrameGroupBlock(b);
    }

    // 若本块此前已计入私有页表延迟映射计数，则在此对称减 1（set 删除返回 true 保证只减一次）。
    if (wasDeferredCounted) {
      const handle = this.pageTables.get(pid);
      if (handle) handle.deferredMappingCount = Math.max(0, handle.deferredMappingCount - 1);
    }
    if (b.mappingScope === 'PROCESS') {
      // 僵尸页表（进程已退出但因 DMA 延迟映射保留）在最后一个延迟映射解绑且页表全空时真正销毁，防页表句柄泄漏。
      const handle = this.pageTables.get(pid);
      if (handle && handle.isZombie && !handle.isDestroyed && handle.deferredMappingCount === 0 && handle.pageTable.size === 0 && handle.pfnToVpn.size === 0) {
        this.destroyPrivateHandle(handle);
      }
    }

    // ⑤ 事件与吞吐指标
    this.freeCount += 1;
    // blocksFreedCount 只计用户主动 SYS_FREE 与自然到期 TIMER_FREE，排除内核 LRU/退出兜底回收，统一吞吐对比口径。
    if (reason === 'SYS_FREE' || reason === 'TIMER_FREE') this.blocksFreedCount += 1;
    // 所有真实完成释放都发 FREE 事件（含 EXIT_RECLAIM/CACHE_LRU/TIMER_FREE），供画像库按 reason 筛选自然释放样本。
    this.deps.emitMonitorEvent({
      type: 'FREE', blockId, pid, sizeBytes, allocTick, freeTick: tick, reason,
    });
    return true;
  }

  sysFree(actorPid: number, actorKseId: number, actorUtid: number | null, blockId: number, tick: number): boolean {
    this.noteTick(tick);
    const b = this.blocks.get(blockId);
    // 重复释放或不存在的句柄计 invalidFreeCount，不改任何状态。
    if (!b || b.freed) {
      this.invalidFreeCount += 1;
      return false;
    }
    // 用户态 sys_free 遇到 DMA 钉住属于“忙拒绝”（区别于退出内核回收路径的转延迟回收），计 busyFreeCount。
    if (b.dmaPinCount > 0) {
      this.busyFreeCount += 1;
      return false;
    }
    const callerTag = actorUtid !== null ? `${actorPid}:u${actorUtid}` : `${actorPid}:${actorKseId}`;
    // 合法释放判定式：禁止用户释放内核自有块、内核栈及任何栈块；共享块要求调用者在 handleHolders 中，
    // 非共享私有块只比对 ownerPidForMapping === actorPid（同进程其它线程可释放，符合同进程共享堆语义）。
    const permitted = !b.isKernelOwned && !b.isKernelStack && !this.stackBlockIds.has(blockId) && (
      (b.isShared && b.handleHolders.has(callerTag)) || (!b.isShared && b.ownerPidForMapping === actorPid)
    );
    if (!permitted) {
      this.invalidFreeCount += 1;
      return false;
    }
    // 释放执行流与创建执行流不同记跨线程释放：反映队列移交后由消费者释放等真实跨流所有权转移。
    if (b.creatorKseId !== actorKseId || (b.creatorUtid ?? null) !== (actorUtid ?? null)) {
      this.crossThreadFreeCount += 1;
    }
    return this.freeBlockInternal(blockId, tick, 'SYS_FREE');
  }

  kernelFreeInternal(blockId: number, tick: number, reason: 'CACHE_LRU' | 'ANCHOR_CLOSE' | 'EXIT_RECLAIM'): boolean {
    this.noteTick(tick);
    const b = this.blocks.get(blockId);
    if (!b || b.freed) return false;
    // 非退出回收的内核释放（如 CACHE_LRU/ANCHOR_CLOSE）只允许作用于内核自有或栈块，严防内核回收路径误删用户私有块。
    if (reason !== 'EXIT_RECLAIM' && !b.isKernelOwned && !b.isKernelStack && !this.stackBlockIds.has(blockId)) return false;
    return this.freeBlockInternal(blockId, tick, reason, 'NORMAL');
  }

  releaseNaturalByTimer(blockId: number, expectedOwnerTag: string, tick: number): boolean {
    this.noteTick(tick);
    // 自然到期释放必须校验期望持有者标签仍持有该块且未钉住：防止定时器触发时块已被移交或释放造成误释放。
    const b = this.blocks.get(blockId);
    if (!b || b.freed || b.dmaPinCount > 0 || !b.handleHolders.has(expectedOwnerTag)) return false;
    return this.freeBlockInternal(blockId, tick, 'TIMER_FREE');
  }

  releaseExitResourcesForHolder(holderTag: string, tick: number): number {
    this.noteTick(tick);
    // 先拷贝桶快照再循环释放：释放过程中 setSoleHolder/清理逻辑会修改原 Set，直接遍历原集合会跳元素。
    const snapshot = Array.from(this.holderBlocks.get(holderTag) ?? []);
    let count = 0;
    for (const id of snapshot) {
      const b = this.blocks.get(id);
      if (!b || b.freed || !isBusinessUserBlock(b)) continue;
      if (this.freeBlockInternal(id, tick, 'EXIT_RECLAIM')) count += 1;
    }
    return count;
  }

  releaseHeldBusinessBlocks(ownerTag: string, tick: number): void {
    this.releaseExitResourcesForHolder(ownerTag, tick);
  }

  releaseProcessResources(pid: number, tick: number): number {
    this.noteTick(tick);
    let released = 0;
    // ① 释放本进程所有残余用户栈与内核栈
    // 内核栈创建时可能跨进程代建，故用 stackCreatorPid 优先判定归属（用户栈回退 ownerPidForMapping）。
    const stackSnapshot = Array.from(this.stackBlockIds);
    for (const id of stackSnapshot) {
      const b = this.blocks.get(id);
      if (!b || b.freed) continue;
      const creatorPid = this.stackCreatorPid.get(id) ?? (b.mappingScope === 'PROCESS' ? b.ownerPidForMapping : -1);
      if (creatorPid !== pid) continue;
      if (this.freeBlockInternal(id, tick, 'EXIT_RECLAIM')) released += 1;
    }
    // ② 快照本进程 privateBlocks 清理非队列业务用户块
    // 已入队（持有标签为 QUEUE: 前缀）的块所有权已移交队列，进程退出绝不能误释放，否则其它进程后续 pop 会读到悬空块。
    const privSnapshot = Array.from(this.privateBlocksByPid.get(pid) ?? []);
    for (const id of privSnapshot) {
      const b = this.blocks.get(id);
      const t = b && b.handleHolders.size > 0 ? (Array.from(b.handleHolders)[0] ?? '') : '';
      if (!b || b.freed || t.startsWith('QUEUE:') || !isBusinessUserBlock(b)) continue;
      if (this.freeBlockInternal(id, tick, 'EXIT_RECLAIM')) released += 1;
    }
    // ③ 收集 `${pid}:` 前缀持有者桶中的业务共享块快照释放（绝不清 QUEUE:/KERNEL: 桶）
    // 共享块按 handleHolders 标签归属释放；仍由本进程执行流持有但已移交队列或内核锚点的共享块不在本步清理。
    const sharedIds = new Set<number>();
    for (const [tag, set] of Array.from(this.holderBlocks.entries())) {
      if (!tag.startsWith(`${pid}:`)) continue;
      for (const id of Array.from(set)) {
        const b = this.blocks.get(id);
        if (b && b.isShared && isBusinessUserBlock(b)) sharedIds.add(id);
      }
    }
    for (const id of sharedIds) {
      if (this.freeBlockInternal(id, tick, 'EXIT_RECLAIM')) released += 1;
    }
    // ⑥ 私有页表销毁或僵尸保留（句柄唯一存于 ProcessPageTableHandle）
    // 若仍有 DMA 延迟映射未解钉（deferredMappingCount>0 或页表非空），页表置僵尸保留供 DMA 完成时查表解绑；
    // 僵尸期间进程不可再调度，待最后一个延迟映射释放后由 freeBlockInternal 自动销毁。
    const handle = this.pageTables.get(pid) ?? this.createFreshHandle(pid);
    if (!handle.isDestroyed) {
      if (handle.deferredMappingCount === 0 && handle.pageTable.size === 0 && handle.pfnToVpn.size === 0) {
        this.destroyPrivateHandle(handle);
      } else {
        handle.isZombie = true;
      }
    }
    return released;
  }

  // DMA 钉页：只允许业务通道且未进入延迟回收状态的存活块被钉住；已延迟回收的块等解钉即可，拒绝再次叠加 I/O。
  pinBufferForDma(blockId: number, tick: number): boolean {
    this.noteTick(tick);
    const b = this.blocks.get(blockId);
    if (!b || b.freed || b.channel !== 'BUSINESS' || b.pendingExitReclaim) return false;
    // dmaPinCount 用整数计数而非布尔量：同一缓冲区可能被多次并发 I/O 引用，最后一次 I/O 完成才真正解钉。
    b.dmaPinCount += 1;
    // pinnedSlotCount 只在单块 dmaPinCount 发生 0→1 跳变时 +1（同块多次钉页只占一个被钉槽位）。
    if (b.dmaPinCount === 1 && b.isSlabSlot) {
      const page = this.slabPages.get(b.pfns[0] ?? -1);
      if (page) page.pinnedSlotCount += 1;
    }
    return true;
  }

  completeDmaIo(pinnedBufBlockId: number, _pinPfn: number, tick: number): void {
    this.noteTick(tick);
    // 防御性解钉：已释放或计数已为 0 时直接忽略，防重复 IRQ1 或重复完成回调把计数减成负数。
    const b = this.blocks.get(pinnedBufBlockId);
    if (!b || b.freed || b.dmaPinCount <= 0) return;
    b.dmaPinCount -= 1;
    // 只在 1→0 跳变时对称减少页级 pinnedSlotCount，保持页级钉住槽数严格等于页内 dmaPinCount>0 的槽数。
    if (b.dmaPinCount === 0 && b.isSlabSlot) {
      const page = this.slabPages.get(b.pfns[0] ?? -1);
      if (page) page.pinnedSlotCount = Math.max(0, page.pinnedSlotCount - 1);
    }
    // 若块在 DMA 期间曾被请求释放（pendingExitReclaim=true），待所有 I/O 解钉后在此统一完成真实回收。
    if (b.dmaPinCount === 0 && b.pendingExitReclaim) {
      this.completeDeferredReclaim(b, tick);
    }
  }

  // 以 DEFERRED_COMPLETE 模式调用释放：绕过普通模式下的“pendingExitReclaim 跳过”守卫，真正执行物理解绑与清零。
  private completeDeferredReclaim(b: BlockRecord, tick: number): void {
    this.freeBlockInternal(b.blockId, tick, 'EXIT_RECLAIM', 'DEFERRED_COMPLETE');
  }

  pinBlock(blockId: number): boolean {
    return this.pinBufferForDma(blockId, this.currentTick);
  }

  unpinBlock(blockId: number, tick?: number): void {
    this.completeDmaIo(blockId, 0, tick ?? this.currentTick);
  }

  // ---------- 命名全局队列 ----------

  pushQueue(queueName: string, senderTag: string, blockId: number, tick: number): { ok: boolean; reason?: 'BUSY' | 'INVALID' } {
    this.noteTick(tick);
    const b = this.blocks.get(blockId);
    // 入队合法性：必须存活、发送者确为当前持有者、是业务用户块且不是栈块；失败计 invalidFreeCount 返回 INVALID。
    if (!b || b.freed || !b.handleHolders.has(senderTag) || !isBusinessUserBlock(b) || this.stackBlockIds.has(blockId)) {
      this.invalidFreeCount += 1;
      return { ok: false, reason: 'INVALID' };
    }
    // DMA 忙或已延迟回收的块不可移交队列：计 busyFreeCount 返回 BUSY。
    if (b.dmaPinCount > 0 || b.pendingExitReclaim) {
      this.busyFreeCount += 1;
      return { ok: false, reason: 'BUSY' };
    }
    // 原子移交所有权：持有者标签从 senderTag 换成 QUEUE:<队列名>，refCount 仍为 1（句柄集合大小不变，绝不出现空集窗口）。
    const toTag = 'QUEUE:' + queueName;
    this.setSoleHolder(b, toTag);
    let queue = this.queueBuffers.get(queueName);
    if (!queue) {
      queue = [];
      this.queueBuffers.set(queueName, queue);
    }
    queue.push(blockId);
    this.deps.emitMonitorEvent({ type: 'QUEUE_TRANSFER', blockId, fromTag: senderTag, toTag, pid: b.ownerPidForMapping, tick });
    return { ok: true };
  }

  popQueueForReceiver(queueName: string, receiverTag: string, receiverPid: number, tick: number): { status: 'OK' | 'INCOMPATIBLE' | 'EMPTY'; blockId: number } {
    this.noteTick(tick);
    const queue = this.queueBuffers.get(queueName);
    const queueTag = 'QUEUE:' + queueName;
    while (queue && queue.length > 0) {
      const id = queue.shift()!;
      const b = this.blocks.get(id);
      // 队列里可能残留已被其它路径释放或改换持有者的陈旧句柄，直接丢弃继续看下一个。
      if (!b || b.freed || !b.handleHolders.has(queueTag)) continue; // 陈旧句柄丢弃
      // 私有块只能被属主进程接收（其映射在属主私有页表）；若非属主进程来取，塞回队尾并立即返回防队头死循环。
      if (!b.isShared && b.ownerPidForMapping !== receiverPid) {
        queue.push(id); // 移回 FIFO 队尾并立即返回，不在一次调用内死循环
        this.invalidFreeCount += 1;
        return { status: 'INCOMPATIBLE', blockId: 0 };
      }
      // 移交接收方持有者标签；共享块映射在全局共享表，跨进程 pop 后接收方查共享表即可正常翻译，无需改页表映射。
      this.setSoleHolder(b, receiverTag);
      if (queue.length === 0) this.queueBuffers.delete(queueName);
      this.deps.emitMonitorEvent({ type: 'QUEUE_TRANSFER', blockId: id, fromTag: queueTag, toTag: receiverTag, pid: receiverPid, tick });
      return { status: 'OK', blockId: id };
    }
    this.queueBuffers.delete(queueName);
    return { status: 'EMPTY', blockId: 0 };
  }

  drainGlobalQueues(tick: number): number {
    this.noteTick(tick);
    // 先汇总去重所有队列中的块号再清空队列容器，防止释放过程中修改队列结构造成遗漏或重复释放。
    const ids = new Set<number>();
    for (const queue of this.queueBuffers.values()) {
      for (const id of queue) ids.add(id);
    }
    this.queueBuffers.clear();
    let released = 0;
    for (const id of ids) {
      if (this.freeBlockInternal(id, tick, 'EXIT_RECLAIM')) released += 1;
    }
    // 清理残留的空 QUEUE: 桶键（若块因延迟回收仍在原标签下以外状态变更，freeBlockInternal 已按持有者清桶，这里兜底空桶）。
    for (const key of Array.from(this.holderBlocks.keys())) {
      if (key.startsWith('QUEUE:')) {
        const bucket = this.holderBlocks.get(key);
        if (!bucket || bucket.size === 0) this.holderBlocks.delete(key);
      }
    }
    return released;
  }

  // ---------- 查询、快照、指标与自检 ----------

  getBlock(blockId: number): BlockRecord | undefined {
    return this.blocks.get(blockId);
  }

  /** 返回内部全部块记录（含已释放历史，供审计核对）。 */
  getAllBlocks(): BlockRecord[] {
    return Array.from(this.blocks.values());
  }

  // 返回当前存活块快照数组；过滤 aliveBlockIds 中可能残留的单点不一致项（双重保险）。
  getAliveBlocks(): BlockRecord[] {
    const result: BlockRecord[] = [];
    for (const id of this.aliveBlockIds) {
      const b = this.blocks.get(id);
      if (b && !b.freed) result.push(b);
    }
    return result;
  }

  getSlabPages(): SlabPageInfo[] {
    return Array.from(this.slabPages.values());
  }

  getSlabPage(pfn: number): SlabPageInfo | undefined {
    return this.slabPages.get(pfn);
  }

  // 暴露 owner 数组引用供只读自检与渲染使用（整数编码：-1 公共空闲、-2 全局混放、0..K-1 区下标）。
  getOwnerArray(): Int16Array {
    return this.owner;
  }

  // 刷新块与所在 Slab 页的最后触碰时间：TOUCH 访问不改变所有权与映射，只更新活性时间戳。
  touchBlock(blockId: number, tick: number): void {
    this.noteTick(tick);
    const b = this.blocks.get(blockId);
    if (!b || b.freed) return;
    b.lastTouchTick = tick;
    if (b.isSlabSlot) {
      const page = this.slabPages.get(b.pfns[0] ?? -1);
      if (page) page.lastTouchTick = tick;
    }
  }

  getFreePoolFrames(): number {
    return this.pool.freeFrames.size;
  }

  // 各区非空归属片数映射：GLOBAL 模式无寿命区归属概念返回空对象，避免界面误画寿命份额条。
  getZoneOwnedFrames(): Record<ZoneId, number> {
    if (this.pool.poolMode === 'GLOBAL') return {};
    const result: Record<ZoneId, number> = {};
    for (const z of this.zones) result[z.cfg.id] = z.ownedPfns.size;
    return result;
  }

  getZoneSummaries(): ZoneSummary[] {
    // GLOBAL 模式返回空数组是契约约定：UI 据此改画“全局占用 + 公共空闲”两段份额条，选区函数也不依赖区摘要。
    if (this.pool.poolMode === 'GLOBAL') return [];
    const summaries: ZoneSummary[] = [];
    for (const zone of this.zones) {
      let nonSharedCount = 0;
      let retainedCount = 0;
      const partial: Record<string, number> = { '64': 0, '128': 0, '256': 0, '512': 0, '1024': 0, '2048': 0 };
      // 聚簇证据键 = slotSize:pageLifeClass:allocSiteId。只有非共享、仍可继续放槽的
      // 未满页才计数；共享页不参与该加成，UNKNOWN 页也不会被后续已知寿命档误引用。
      const clusterSiteCounts: Record<string, number> = {};
      for (const pfnSet of zone.slabPagesByClass.values()) {
        for (const pfn of pfnSet) {
          const page = this.slabPages.get(pfn);
          // 半满滞留统计只计非共享 Slab 页：共享页不参与合并腾空，且生命周期靠移交释放，混入会扭曲整理压力信号。
          if (!page || page.isSharedPage) continue;
          nonSharedCount += 1;
          if (page.liveSlots <= Math.floor(page.totalSlots / 2)) retainedCount += 1;
          if (page.liveSlots < page.totalSlots) {
            partial[String(page.slotSize)] = (partial[String(page.slotSize)] ?? 0) + 1;
            const clusterKey = `${page.slotSize}:${page.pageLifeClass}:${page.clusterSiteId}`;
            clusterSiteCounts[clusterKey] = (clusterSiteCounts[clusterKey] ?? 0) + 1;
          }
        }
      }
      const summary: ZoneSummary = {
        zoneId: zone.cfg.id,
        ownedCount: zone.ownedPfns.size,
        slabPageCount: nonSharedCount,
        retainedPermille: nonSharedCount > 0 ? Math.floor((retainedCount * 1000) / nonSharedCount) : 0,
        partialPagesByClass: partial,
        // 路由器按复合键 O(1) 查询；没有匹配的已知寿命页时该对象为空但字段仍存在。
        clusterSiteCounts,
      };
      if (this.pool.poolMode === 'G3_QUOTA') {
        // G3 专属字段供份额条绘制三段结构：非空占用、私有空闲、基础设施借用（三者之和恒等于该区配额）。
        summary.privateFreeCount = zone.privateFreePfns.size;
        summary.infrastructureInUseCount = zone.infrastructureInUsePfns.size;
      }
      summaries.push(summary);
    }
    return summaries;
  }

  getBlockLocation(blockId: number): { pfns: number[]; slotIndex: number; zoneId: ZoneId; vaddr: number } | null {
    const b = this.blocks.get(blockId);
    if (!b || b.freed) return null;
    return { pfns: [...b.pfns], slotIndex: b.slotIndex, zoneId: b.zoneId, vaddr: b.vaddr };
  }

  getDeferredBlockCount(): number {
    return this.deferredBlockIds.size;
  }

  getHolderBlockCount(holderTag: string): number {
    return this.holderBlocks.get(holderTag)?.size ?? 0;
  }

  getInfraBorrowCountByZone(): Record<string, number> {
    return this.pool.getInfraBorrowCountByZone();
  }

  getPrivateFreePfns(zoneId: string): number[] {
    return this.pool.getPrivateFreePfns(zoneId);
  }

  getOwnedPfns(zoneId: string): number[] {
    return this.pool.getOwnedPfns(zoneId);
  }

  getInfraOriginZone(pfn: number): number {
    return this.pool.getInfraOriginZone(pfn);
  }

  // 最终 OOM 放弃计数唯一入口：只由外层宏/世界任务在首次+3 次重试全败时调用，单次 sysAlloc 失败绝不调用。
  recordMacroOomReject(sizeBytes: number): void {
    this.oomRejectCount += 1;
    if (sizeBytes <= 2048) this.oomRejectSmall += 1;
    else this.oomRejectBig += 1;
  }

  // 期末瞬时槽内尺寸取整浪费：只统计 Slab 槽块 (slotSize-sizeBytes)，独占尾页浪费另列 bigTailWasteBytes。
  private computeSizeRoundingWasteInstant(): number {
    let sum = 0;
    for (const bid of this.aliveBlockIds) {
      const b = this.blocks.get(bid);
      if (b && !b.freed && b.isSlabSlot) sum += b.slotSize - b.sizeBytes;
    }
    return sum;
  }

  private computeSampleInputs(): { freePoolFrames: number; strandedBytes: number } {
    // 滞留字节采样口径 = 非共享 Slab 页空槽字节 + 独占块页尾未用字节（排除共享空槽与槽内取整损耗，专测可整理滞留）。
    let nonSharedEmptySlotBytes = 0;
    for (const page of this.slabPages.values()) {
      if (page.isSharedPage) continue;
      nonSharedEmptySlotBytes += (page.totalSlots - page.liveSlots) * page.slotSize;
    }
    let bigTailWasteBytes = 0;
    for (const bid of this.aliveBlockIds) {
      const b = this.blocks.get(bid);
      if (b && !b.freed && !b.isSlabSlot) bigTailWasteBytes += b.pfns.length * PAGE_SIZE - b.sizeBytes;
    }
    return { freePoolFrames: this.pool.freeFrames.size, strandedBytes: nonSharedEmptySlotBytes + bigTailWasteBytes };
  }

  getMetricsSnapshot(): MetricsSnapshot {
    // 栈页统计遍历 activeStackIds（含延迟未解钉但仍占物理片的栈块），保证物理占用口径不漏未释放栈页。
    let kernelStackPagesUsed = 0;
    let stackPagesInInfrastructurePool = 0;
    for (const id of this.activeStackIds) {
      const b = this.blocks.get(id);
      if (!b || b.freed) continue;
      stackPagesInInfrastructurePool += b.pfns.length;
      if (b.isKernelStack) kernelStackPagesUsed += b.pfns.length;
    }
    // 扫描非空 Slab 页主表统计共享页数与非共享半满页数：半满判据为 liveSlots <= floor(totalSlots/2)。
    let kernelSharedPageCount = 0;
    let nonSharedSlabCount = 0;
    let retainedCount = 0;
    for (const page of this.slabPages.values()) {
      // 共享页计数与非共享半满滞留页比例分开统计：retainedPagePermille 分母只含非共享 Slab 页。
      if (page.pageKind === 'USER_SHARED') kernelSharedPageCount += 1;
      if (!page.isSharedPage) {
        nonSharedSlabCount += 1;
        if (page.liveSlots <= Math.floor(page.totalSlots / 2)) retainedCount += 1;
      }
    }
    // 组装严格 41 个契约字段的指标快照（kernel 总装层随后会覆盖调度/中断/任务完成数等属于内核的字段）。
    return {
      // 时间与公共池水位组：固定时长下跨策略可比。
      durationTicks: this.currentTick,
      freePoolFrames: this.pool.freeFrames.size,
      avgFreePoolPermille: this.metricsSampler.meanFreePoolPermille(),
      poolEmptyTimePermille: this.metricsSampler.poolEmptyTimePermille(),
      admissionRatePermille: this.admissionBizTotal > 0 ? Math.floor((this.admissionBizOk * 1000) / this.admissionBizTotal) : 0,
      // 宏观最终 OOM 与微观首次饥饿两组口径并列输出，彻底消除“OOM 次数到底是单次申请失败还是重试耗尽”的歧义。
      oomRejectCount: this.oomRejectCount,
      initialStarveCount: this.initialStarveCount,
      initialStarveSmall: this.initialStarveSmall,
      initialStarveBig: this.initialStarveBig,
      oomRejectSmall: this.oomRejectSmall,
      oomRejectBig: this.oomRejectBig,
      completedTaskCount: 0, // 由内核总装覆盖
      // 碎片与吞吐组：单位正常释放块滞留字节积分与平均滞留字节配对解读。
      blocksFreedCount: this.blocksFreedCount,
      meanStrandedBytes: this.metricsSampler.meanStrandedBytes(),
      strandedByteTicksPerFreedBlock: this.metricsSampler.strandedByteTicksPerFreedBlock(this.blocksFreedCount),
      // 相位翻转滞后由无头离线评测脚本计算并回填，内存层不参与寿命相位真值对比故置 -1。
      phaseFlipLag1Ticks: -1,
      phaseFlipLag2Ticks: -1,
      phaseFlipLagMeanTicks: -1,
      // 页内浪费、滞留页比例与回收次数组。
      strandedWastePermille: this.metricsSampler.strandedWastePermille(),
      retainedPagePermille: nonSharedSlabCount > 0 ? Math.floor((retainedCount * 1000) / nonSharedSlabCount) : 0,
      sizeRoundingWasteBytes: this.computeSizeRoundingWasteInstant(),
      slabPagesRecycled: this.slabPagesRecycled,
      pageRecycleCount: this.pool.pageRecycleCount,
      // 整理代价组：搬移槽数、实际消耗 CPU tick 与扣入内核债务的总 tick。
      movedSlots: this.movedSlotsTotal,
      compactCpuTicksSpent: this.compactCpuTicksSpent,
      contextSwitchCount: 0,
      ultSwitchCount: 0,
      kernelDebtTicksTotal: this.compactionDebtTicksTotal, // 独立模式返回 M 整理债务累计，K 总装覆盖为全局总账
      carrierBlockCascadeTicks: 0,
      crossThreadFreeCount: this.crossThreadFreeCount,
      interruptCount: 0,
      deadlineMissCount: 0,
      abnormalLockExitCount: 0,
      invalidFreeCount: this.invalidFreeCount,
      invalidLockOpCount: 0,
      // 栈、共享、DMA 忙拒绝与基础设施借用统计组。
      kernelStackPagesUsed,
      kernelSharedPageCount,
      busyFreeCount: this.busyFreeCount,
      stackPagesInInfrastructurePool,
      // 以下三项调度/创建队列指标由内核总装层掌握并覆盖，独立内存模式下填 0 占位。
      spawnStarveRetryTicks: 0,
      spawnPendingAtEnd: 0,
    };
  }

  // 兼容旧指标结构：在标准快照上附带当前 tick、累计分配/释放次数与近似滞留字节时间积分。
  getMetrics(): MemoryMetricsResult {
    return {
      ...this.getMetricsSnapshot(),
      tick: this.currentTick,
      allocCount: this.allocCount,
      freeCount: this.freeCount,
      strandedByteTicks: this.metricsSampler.sumStrandedSampledBytes * 16,
    };
  }

  getRenderSnapshot(tick?: number): MemoryRenderResult {
    if (tick !== undefined) this.noteTick(tick);
    const zoneIndex = new Uint8Array(this.totalFrames);
    // fillPermille 必须用 Uint16Array 存 0..1000 千分比，若用 Uint8Array 会在超过 255 时溢出回绕导致染色错乱。
    const fillPermille = new Uint16Array(this.totalFrames);
    const flagBits = new Uint8Array(this.totalFrames);
    // Frame-Group 帧反查所属存活块，用于栈标志位与负载率染色
    const frameOwnerBlock = new Map<number, BlockRecord>();
    for (const bid of this.aliveBlockIds) {
      const b = this.blocks.get(bid);
      if (!b || b.freed || b.isSlabSlot) continue;
      for (const pfn of b.pfns) frameOwnerBlock.set(pfn, b);
    }

    for (let pfn = 0; pfn < this.totalFrames; pfn += 1) {
      const o = this.owner[pfn] ?? -1;
      const inPrivateFree = this.pool.isPrivateFreeFrame(pfn);
      const inInfra = this.pool.isInfraFrame(pfn);
      let bits = 0;
      let fill = 0;
      // 位标志先写互斥的池状态位：8=G3 私有空闲、16=G3 基础设施借用（两集合互斥故 8 与 16 绝不同时点亮）。
      if (inPrivateFree) bits |= 8;
      if (inInfra) bits |= 16;

      // zoneIndex 颜色编码映射：255 代表公共 FreePool（深灰蓝），254 代表 owner=-2 全局混放占用（灰蓝 #64748B），
      // 0..K-1 直接对应 zones 数组下标；把 owner=-2 映射为 254 可避免把全局基线占用涂成普通区绿色误导观众。
      if (o === -1 && !inPrivateFree) {
        zoneIndex[pfn] = 255; // 公共 FreePool
      } else if (o === -2) {
        zoneIndex[pfn] = 254; // 全局混放占用 owner=-2
      } else {
        // G3 私有空闲片 owner 虽为区号，但 zoneIndex 仍保留区索引供份额条识别，具体空闲样式由 flagBits 第 8 位叠加表达。
        zoneIndex[pfn] = o >= 0 && o < 254 ? o : 255;
      }

      const page = this.slabPages.get(pfn);
      if (page) {
        // Slab 页填充率按活槽比例（liveSlots/totalSlots），并叠加钉住位 2 与共享位 4。
        fill = Math.floor((page.liveSlots * 1000) / page.totalSlots);
        if (page.pinnedSlotCount > 0) bits |= 2;
        if (page.isSharedPage || page.pageKind === 'USER_SHARED') bits |= 4;
      } else {
        const ownerBlock = frameOwnerBlock.get(pfn);
        if (ownerBlock) {
          // 独占 Frame-Group 填充率按有效字节/组总字节计算并夹在 [1,1000]：非空占用片即使只用了 1 字节也不染成空片。
          fill = Math.min(1000, Math.max(1, Math.floor((ownerBlock.sizeBytes * 1000) / (ownerBlock.pfns.length * PAGE_SIZE))));
          if (ownerBlock.isKernelStack) bits |= 1;
          if (ownerBlock.dmaPinCount > 0) bits |= 2;
        }
      }
      fillPermille[pfn] = fill;
      flagBits[pfn] = bits;
    }

    const layoutMode = this.pool.poolMode === 'GLOBAL' ? 'GLOBAL_POOL' : this.pool.poolMode === 'G3_QUOTA' ? 'G3_QUOTA' : 'ZONES';
    return {
      layoutMode,
      zoneIndex,
      fillPermille,
      flagBits,
      freePoolFrames: this.pool.freeFrames.size,
      tick: this.currentTick,
      // owner 返回副本而非内部引用，防止 UI 或外部调用方意外修改池账本数组。
      owner: new Int16Array(this.owner),
    };
  }

  getFingerprintState(): {
    freePfns: number[];
    aliveBlocks: Array<{ blockId: number; sizeBytes: number; zoneId: string; vaddr: number; pfns: number[] }>;
    slabPagesRecycled: number;
    idleFrameSampleSum: number;
    oomRejectCount: number;
    blocksFreedCount: number;
  } {
    // 可复现指纹必须排序后输出：Set/Map 迭代顺序理论上确定，但显式按 blockId/PFN 排序可彻底消除插入历史差异影响。
    const alive: Array<{ blockId: number; sizeBytes: number; zoneId: string; vaddr: number; pfns: number[] }> = [];
    for (const b of this.getAliveBlocks()) {
      alive.push({ blockId: b.blockId, sizeBytes: b.sizeBytes, zoneId: b.zoneId, vaddr: b.vaddr, pfns: [...b.pfns] });
    }
    alive.sort((a, b) => a.blockId - b.blockId);
    return {
      // 物理片数组按数值升序排序，保证指纹对集合内部哈希迭代顺序完全免疫。
      freePfns: Array.from(this.pool.freeFrames).sort((a, b) => a - b),
      aliveBlocks: alive,
      slabPagesRecycled: this.slabPagesRecycled,
      idleFrameSampleSum: this.metricsSampler.idleFrameSampleSum,
      oomRejectCount: this.oomRejectCount,
      blocksFreedCount: this.blocksFreedCount,
    };
  }

  getByteConservationBreakdown(): {
    livePayloadBytes: number;
    sizeRoundingWasteBytes: number;
    emptySlotBytes: number;
    bigTailWasteBytes: number;
    freePoolBytes: number;
    g3PrivateFreeBytes: number;
    totalBytes: number;
    sumBytes: number;
  } {
    let livePayloadBytes = 0;
    let sizeRoundingWasteBytes = 0;
    let bigTailWasteBytes = 0;
    // 有效负载、槽内取整损耗、独占页尾损耗三项互斥拆分每个存活块的字节构成。
    for (const bid of this.aliveBlockIds) {
      const b = this.blocks.get(bid);
      if (!b || b.freed) continue;
      livePayloadBytes += b.sizeBytes;
      if (b.isSlabSlot) sizeRoundingWasteBytes += b.slotSize - b.sizeBytes;
      else bigTailWasteBytes += b.pfns.length * PAGE_SIZE - b.sizeBytes;
    }
    // emptySlotBytes 此处计入全部非空 Slab 页（含共享页）的空槽字节，确保六大去向覆盖 100% 物理字节。
    let emptySlotBytes = 0;
    for (const page of this.slabPages.values()) emptySlotBytes += (page.totalSlots - page.liveSlots) * page.slotSize;
    let g3PrivateFreeBytes = 0;
    if (this.pool.poolMode === 'G3_QUOTA') {
      // G3 私有空闲片未进公共 FreePool，单独作为一项计入守恒式（非 G3 恒为 0）。
      for (const z of this.zones) g3PrivateFreeBytes += z.privateFreePfns.size * PAGE_SIZE;
    }
    const freePoolBytes = this.pool.freeFrames.size * PAGE_SIZE;
    const totalBytes = this.totalFrames * PAGE_SIZE;
    return {
      livePayloadBytes,
      sizeRoundingWasteBytes,
      emptySlotBytes,
      bigTailWasteBytes,
      freePoolBytes,
      g3PrivateFreeBytes,
      totalBytes,
      sumBytes: livePayloadBytes + sizeRoundingWasteBytes + emptySlotBytes + bigTailWasteBytes + freePoolBytes + g3PrivateFreeBytes,
    };
  }

  verifyInvariants(mode: 'fast' | 'deep' = 'deep'): string[] {
    // 将管理器内部私有账本只读透传给自检上下文；三个回调让自检器无需访问 PagePool 私有字段即可 O(1) 取数。
    const context: InvariantContext = {
      // 池与物理片归属组：供 I1/I2/I3、GLOBAL 与 G3 配额守恒核对。
      totalFrames: this.totalFrames,
      poolMode: this.pool.poolMode,
      owner: this.owner,
      freeFrames: this.pool.freeFrames,
      zones: this.zones,
      infraOriginZone: this.pool.infraOriginZone,
      slabPages: this.slabPages,
      // 块账本与持有者索引组：供句柄计数、持有者互逆、延迟标记与栈保护核对。
      blocks: this.blocks,
      aliveBlockIds: this.aliveBlockIds,
      holderBlocks: this.holderBlocks,
      deferredBlockIds: this.deferredBlockIds,
      stackBlockIds: this.stackBlockIds,
      // 三类映射表句柄组：供 I4 映射隔离、无别名与区间重叠核对。
      kernelMappingTable: this.kernelMappingTable,
      sharedMappingTable: this.sharedMappingTable,
      pageTables: this.pageTables,
      // 池私有状态只读访问回调：避免自检模块直接依赖 PagePool 内部结构。
      getGlobalOwnedCount: () => this.pool.globalOwnedCount,
      getG3Quota: (zIdx: number) => this.pool.quotas[zIdx] ?? 0,
      isPrivateFreeFrame: (pfn: number) => this.pool.isPrivateFreeFrame(pfn),
      isInfraFrame: (pfn: number) => this.pool.isInfraFrame(pfn),
    };
    return verifyMemoryInvariants(context, mode);
  }
}
