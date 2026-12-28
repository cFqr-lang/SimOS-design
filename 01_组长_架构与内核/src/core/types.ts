/**
 * SimOS 组长工作区公共类型契约。
 * 所有核心模块通过本文件共享数据结构，不在这里放实现逻辑。
 */
export type TaskState = 'NEW' | 'READY' | 'RUNNING' | 'BLOCKED' | 'TERMINATED';
export type BlockReason = 'DISK_IO' | 'NET_POLL' | 'MUTEX_WAIT' | 'SEM_WAIT' | 'JOIN_WAIT' | 'SLEEP' | 'QUEUE_WAIT' | null;
export type ThreadModel = 'KTHREAD' | 'KLT' | 'ULT' | 'LWP' | 'FIBER';
export type WorkloadKind = 'IO_HEAVY' | 'NET_SESSION' | 'CPU_HEAVY' | 'INTERACTIVE' | 'BATCH' | 'DAEMON' | 'REALTIME';
export type ProcessRole = 'KERNEL_DAEMON' | 'SYSTEM' | 'DAEMON' | 'APP';
export type PageKind = 'USER_PRIVATE' | 'USER_SHARED' | 'KERNEL';
export type LifeClass = 'FAST' | 'NORMAL' | 'SLOW' | 'UNKNOWN';
export type ZoneId = 'Z_UFAST' | 'Z_FAST' | 'Z_NORMAL' | 'Z_SLOW' | 'Z_USLOW' | 'GLOBAL';
export type MappingScope = 'PROCESS' | 'KERNEL_SHARED' | 'KERNEL';
export type FreeReason = 'SYS_FREE' | 'TIMER_FREE' | 'EXIT_RECLAIM' | 'CACHE_LRU' | 'ANCHOR_CLOSE';

export interface FdEntry { fd: number; kind: 'FILE' | 'SOCKET_LISTEN' | 'SOCKET_CONN'; targetId: number; refCount: number; nonBlocking: boolean; openTick: number; }
export interface MutexRecord { mutexId: string; ownerTag: string | null; state: 'FREE' | 'HELD' | 'ORPHANED'; waitQueue: string[]; }
export interface PageTableEntry { vpn: number; pfn: number; refCount: number; zoneTag: string; }
export interface ProcessPageTableHandle { pageTable: Map<number, PageTableEntry>; pfnToVpn: Map<number, number>; vpnBitmap: Uint32Array; deferredMappingCount: number; isZombie: boolean; isDestroyed: boolean; }
export interface SlabPageInfo { pfn: number; ownerZone: ZoneId; ownerPid: number; isSharedPage: boolean; pageKind: PageKind; mappingScope: MappingScope; slotSize: number; totalSlots: number; liveSlots: number; pinnedSlotCount: number; slotBlocks: Int32Array; clusterSiteId: string; pageLifeClass: LifeClass; lastTouchTick: number; }
export interface BlockRecord {
  blockId: number; // 全局句柄，0 只作为无效句柄哨兵。
  ownerPidForMapping: number; // PROCESS 映射所属 PID。
  creatorUtid: number | null; // ULT/Fiber 创建者，KSE 创建时为 null。
  sizeBytes: number; // 用户请求的原始字节数。
  slotSize: number; // Slab 槽尺寸，大对象使用 0。
  mappingScope: MappingScope; // 决定访问哪一张页表。
  pageKind: PageKind; // 决定页纯度和整理边界。
  zoneId: ZoneId; // 物理片展示和策略统计所属区域。
  pfns: number[]; // 该块占用的物理页，顺序固定。
  vpnBase: number; // 逻辑虚拟页起点。
  vpnCount: number; // 独占页组映射的页数。
  vaddr: number; // 句柄当前逻辑地址，整理后会更新。
  slotIndex: number; // Slab 页内槽位，大对象固定为 0。
  freed: boolean; // 释放幂等判断的唯一标记。
  allocTick: number; // 分配发生的虚拟 tick。
  freeTick: number | null; // 最终释放 tick，未释放时为 null。
  dmaPinCount: number; // DMA 钉住引用数，正数时禁止清槽。
  pendingExitReclaim: boolean; // 进程退出后等待 IRQ1 的延迟回收标志。
  handleHolders: Set<string>; // 活块必须恰好有一个句柄持有者。
  isKernelOwned: boolean; // 内核缓存和设备缓冲不进入业务寿命学习。
  isKernelStack: boolean; // 内核栈使用独占页组和 kernelPageTable。
  channel: 'BUSINESS' | 'USER_STACK' | 'KERNEL_STACK' | 'KERNEL_BUFFER'; // 内部用途通道。
  allocSiteId: string; // 静态调用点键，不含循环次数和未来字段。
}
export interface CallFrame { func: string; returnPc: number; }
export type PendingOp =
  | { kind: 'MALLOC_RETRY'; sizeBytes: number; saveAs: string; isShared: boolean; retriesLeft: number; resumePc: number }
  | { kind: 'BLOCKING_SYSCALL'; opSeq: number; syscallName: 'IO_READ' | 'SOCK' | 'LOCK' | 'SEM_WAIT' | 'POP_Q'; argSnapshot: Record<string, string | number | boolean | null>; saveResultAs?: string; resumePc: number; pendingResult: number | null }
  | { kind: 'SPAWN_STACK_RETRY'; opSeq: number; spawnKind: 'PROCESS' | 'KLT' | 'LWP' | 'ULT'; request: Record<string, string | number | boolean | null>; nextOrdinal: number; remaining: number; resumePc: number }
  | null;
export interface ExecContext {
  pc: number; // 当前函数 LoadedInstr 数组下标。
  currentFunc: string; // 当前执行函数名。
  localVars: Map<string, number>; // 句柄和系统调用结果变量表。
  callFrames: CallFrame[]; // CALL/RETURN 使用的调用帧栈。
  pendingOp: PendingOp; // 阻塞或重试操作的恢复状态。
  nextOpSeq: number; // 每个执行流单调递增的副作用序号。
  lastSyscallResult: number; // 最近一次系统调用返回值。
  rngState: number; // 执行流独立的确定性随机状态。
}
export type MicroInstr =
  | { op: 'CALL'; func: string } | { op: 'RETURN' } | { op: 'OPEN'; fileKey: string; saveFdAs: string } | { op: 'CLOSE'; fdVar: string }
  | { op: 'SOCK'; action: 'LISTEN' | 'ACCEPT' | 'RECV' | 'SEND' | 'CLOSE'; nonBlock?: boolean; saveFdAs?: string; saveResultAs?: string }
  | { op: 'MALLOC'; size: number; saveAs: string; shared?: boolean } | { op: 'TOUCH'; varName: string; costTicks?: number } | { op: 'FREE'; varName: string }
  | { op: 'PUSH_Q'; queueName: string; varName: string } | { op: 'POP_Q'; queueName: string; saveAs: string } | { op: 'LOCK'; mutexName: string } | { op: 'UNLOCK'; mutexName: string }
  | { op: 'SEM_WAIT'; semName: string } | { op: 'SEM_POST'; semName: string } | { op: 'IO_READ'; fdVar: string; size: number; nonBlock?: boolean; pinUserBuf?: boolean; userBufVar?: string; saveResultAs?: string }
  | { op: 'SLEEP'; ticks: number } | { op: 'YIELD' } | { op: 'LOOP'; times: number; body: MicroInstr[] } | { op: 'SPAWN_KLT'; scriptFunc: string; count: number }
  | { op: 'SPAWN_ULT'; scriptFunc: string; count: number } | { op: 'SPAWN_FIBER'; scriptFunc: string; count: number } | { op: 'EXIT' };
export interface LoadedInstr { instr: Exclude<MicroInstr, { op: 'LOOP' }>; siteTag: string; }
export interface PCB {
  pid: number; ppid: number; programName: string; role: ProcessRole; isKernelProcess: boolean;
  state: TaskState; priority: number;
  workloadHintForScenario: WorkloadKind; // 只给世界脚本使用，不能进入策略层。
  fdTable: Map<number, FdEntry>; // 进程级 fd 表，线程共享。
  privateBlocks: Set<number>; // 本进程私有块索引。
  kseIds: number[]; // 所属 KSE ID，保持创建顺序。
  mutexHeld: Set<string>; // UI 展示用的锁汇总。
  cpuTimeUsedTicks: number; diskIoBlockTotalTicks: number; netBlockTotalTicks: number;
  exitTick: number | null; deadlineMissCount: number; scriptData: Record<string, unknown>;
}
export interface KSE {
  kseId: number; pid: number; model: 'KTHREAD' | 'KLT' | 'LWP' | 'PROCESS_MAIN';
  state: TaskState; priority: number; cpuId: number;
  remainingQuantumTicks: number; // 当前时间片剩余预算。
  kernelDebtTicks: number; // 上下文切换和整理产生的真实内核债务。
  blockReason: BlockReason; blockUntilTick: number;
  blockedOnBehalfOfUtid: number | null; // ULT 阻塞宿主时记录发起 UCB。
  waitingMutexId: string | null; heldMutexIds: Set<string>;
  kernelStackBlockId: number; userStackBlockId: number;
  execContext: ExecContext; ultDispatcherPid: number | null;
}
export interface UCB {
  utid: number; pid: number; model: 'ULT' | 'FIBER'; boundKseId: number;
  state: TaskState; blockReason: BlockReason; blockUntilTick: number; priority: number;
  heldMutexIds: Set<string>; userStackBlockId: number; execContext: ExecContext;
  carrierBlockedCascade: boolean; // 是否因宿主 KSE 阻塞而连带停滞。
}
export interface ZoneConfig { id: ZoneId; labelName: string; shortName: string; colorHex: string; classBucket: 'UFAST' | 'FAST' | 'NORMAL' | 'SLOW' | 'USLOW'; neutralScorePermille: number; }
export interface ZoneRuntime { cfg: ZoneConfig; ownedPfns: Set<number>; infrastructureFreePfns: Set<number>; infrastructureInUsePfns: Set<number>; slabPagesByClass: Map<number, Set<number>>; partialPagesBySite: Map<string, Set<number>>; }
export interface KernelAllocRequest {
  pid: number; kseId: number; creatorUtid: number | null;
  sizeBytes: number; isShared: boolean; isKernelOwned: boolean; isKernelStack: boolean;
  channel: 'BUSINESS' | 'USER_STACK' | 'KERNEL_STACK' | 'KERNEL_BUFFER'; // 业务、栈和内核缓冲的边界。
  allocSiteId: string; // 静态站点键，不能携带寿命真值。
  anchor: AnchorRef | null; tick: number;
}
export interface AnchorRef { kind: 'INODE_CACHE' | 'SOCKET_BUF'; targetId: number; }
export interface ZoneSummary { zoneId: ZoneId; ownedCount: number; privateFreeCount: number; slabPageCount: number; retainedPermille: number; partialPagesByClass: Record<string, number>; }
export interface GlobalPressureView { freePoolFrames: number; freePoolPermille: number; cpuBusyPermille: number; ticksSinceLastCompact: number; tick: number; }
export interface AllocDecision { targetZoneId: ZoneId; lifeClassUsed: LifeClass; reasonCode: string; reasonText: string; zoneScores: Record<string, number>; requestPageMerge: boolean; }
export interface AllocOutcome { ok: boolean; blockId: number; zoneId: ZoneId | null; decision: AllocDecision | null; }
export interface CompactReport { movedSlots: number; reclaimedPages: number; cpuTicksSpent: number; }
export interface MetricsSnapshot { tick: number; allocCount: number; freeCount: number; initialStarveCount: number; oomRejectCount: number; blocksFreedCount: number; slabPagesRecycled: number; pageRecycleCount: number; compactCpuTicksSpent: number; strandedByteTicks: number; busyFreeCount: number; }
export interface MemoryRenderSnapshot { tick: number; owner: Int16Array; zoneIndex: Uint8Array; freePoolFrames: number; metrics: MetricsSnapshot; }
export interface LifecycleEstimate { lifeClass: LifeClass; confidencePermille: number; effectiveSamples: number; behaviorTag: string; }
export interface MonitorEvent { type: 'ALLOC' | 'FREE' | 'SYSCALL' | 'SCHED_STAT' | 'FD_CHANGE' | 'KERNEL_TASK'; tick: number; blockId?: number; pid?: number; ownerKseId?: number; sizeBytes?: number; allocSiteId?: string; isShared?: boolean; isKernelOwned?: boolean; syscallName?: string; reason?: FreeReason; }
export interface PolicySwitches { enableOnlineProfile: boolean; enableContextCluster: boolean; enableCompaction: boolean; enableAnchorBind: boolean; enableBehaviorTrace: boolean; }
export interface KernelOptions { rootSeed?: number; cpuCount?: number; quantumTicks?: number; totalFrames?: number; policySwitches?: Partial<PolicySwitches>; }
export interface MemoryDeps { getPolicySwitches(): Readonly<PolicySwitches>; getLifecycleEstimate(req: KernelAllocRequest): LifecycleEstimate; reclaimCleanPageCache(targetFrames: number): number; getProcessPageTable(pid: number): ProcessPageTableHandle; }
export interface IMemoryManager { sysAlloc(req: KernelAllocRequest): AllocOutcome; sysFree(blockId: number, actorTag: string, tick: number): boolean; kernelFreeInternal(blockId: number, tick: number, reason: FreeReason): boolean; pinBlock(blockId: number): boolean; unpinBlock(blockId: number, tick: number): void; getBlock(blockId: number): BlockRecord | undefined; getMetrics(): MetricsSnapshot; getRenderSnapshot(tick: number): MemoryRenderSnapshot; compact(tick: number): CompactReport; verifyInvariants(): string[]; }
export interface IPolicyEngine { getEstimateForContext(allocSiteId: string, isShared: boolean, isKernelOwned: boolean, tick: number): LifecycleEstimate; onKernelEvent(event: MonitorEvent): void; getProfileStats(): { trackedContexts: number; totalLifetimeClosed: number }; }
export interface SyscallInstr { instr: MicroInstr; context: ExecContext; pid: number; kseId: number; utid: number | null; siteTag?: string; }
export interface SyscallStepStatus { state: 'COMPLETED' | 'BLOCKED' | 'YIELDED' | 'TERMINATED'; result: number; }
export interface ExecHost { getFunction(name: string): LoadedInstr[]; submitInstruction(request: SyscallInstr): SyscallStepStatus; }
export interface PlannedBatchItem { logicalTaskOrdinal: number; allocSiteId: string; sizeBytes: number; plannedHoldTicks: number; isShared: boolean; }
export interface PlannedBatch { tick: number; items: PlannedBatchItem[]; }
export interface NaturalFreeEntry { blockId: number; plannedFreeTick: number; ownerTag: string; }
export interface KernelSnapshot { tick: number; processes: PCB[]; kses: KSE[]; ucbs: UCB[]; memory: MemoryRenderSnapshot; metrics: MetricsSnapshot; estimates: Array<{ contextKey: string; estimate: LifecycleEstimate }>; }
