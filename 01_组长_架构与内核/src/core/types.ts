/**
 * SimOS v2.5.5 公共契约，定义来自设计 §3.2.4、§4.3–4.6、§6.1、§7.2 和 §9.4。
 * 组长维护共享接口。演示工作台的视图和测试夹具类型分别留在各自模块。
 */

/** 场景模板和内核共用静态站点键，循环展开后的 PC 不参与组装。 */
export function buildAllocSiteId(func: string, siteTag: string): string {
  return func + '@' + siteTag;
}

export type TaskState = 'NEW' | 'READY' | 'RUNNING' | 'BLOCKED' | 'TERMINATED';
export type BlockReason = 'DISK_IO' | 'NET_POLL' | 'MUTEX_WAIT' | 'SEM_WAIT' | 'JOIN_WAIT' | 'SLEEP' | 'QUEUE_WAIT' | 'WORLD_CHANNEL' | null;
export type ThreadModel = 'KTHREAD' | 'KLT' | 'ULT' | 'LWP' | 'FIBER';
export type WorkloadKind = 'IO_HEAVY' | 'NET_SESSION' | 'CPU_HEAVY' | 'INTERACTIVE' | 'BATCH' | 'DAEMON' | 'REALTIME';
export type ProcessRole = 'KERNEL_DAEMON' | 'SYSTEM' | 'DAEMON' | 'APP';
export type PageKind = 'USER_PRIVATE' | 'USER_SHARED' | 'KERNEL';
export type LifeClass = 'FAST' | 'NORMAL' | 'SLOW' | 'UNKNOWN';

export interface FdEntry {
  fd: number;
  kind: 'FILE' | 'SOCKET_LISTEN' | 'SOCKET_CONN';
  targetId: number;              // inode 或 socket 连接号
  refCount: number;              // fd 自身引用计数（同进程线程共享 fdTable，不随线程创建递增；仅 sys_open/dup 增、sys_close 减）
  nonBlocking: boolean;
  openTick: number;
}

export interface MutexRecord {
  mutexId: string;               // 进程内锁内部键 `${pid}:${mutexName}`
  ownerTag: string | null;       // 持有者执行流标签：KSE 为 `${pid}:${kseId}`，UCB 为 `${pid}:u${utid}`；空闲/孤儿锁为 null
  state: 'FREE' | 'HELD' | 'ORPHANED';
  waitQueue: string[];           // 等待者执行流标签 FIFO 队列
}

// 标准 MMU 页表项：vpn -> pfn 是地址翻译唯一依据；refCount/zoneTag 为内核软件统计字段，硬件翻译不读它们
export interface PageTableEntry {
  vpn: number;
  pfn: number;
  refCount: number;              // 页内当前存活映射块数（多槽页恒等于页内活槽数；独占片组每片为 1），仅随槽分配/释放/搬移 ±1
  zoneTag: string;               // 软件染色统计冗余（分区模式存 zoneId 字符串；全局混放模式 G1/G2/G6 存 'GLOBAL'）
}

export interface PCB {
  pid: number;
  ppid: number;
  programName: string;
  role: ProcessRole;
  isKernelProcess: boolean;
  state: TaskState;              // 派生状态，按 3.3 节固定优先级规则计算
  priority: number;              // 0 最高 ~ 9 最低
  workloadHintForScenario: WorkloadKind; // 仅世界脚本引擎读取决定跑哪个行为脚本，【严禁进策略层】
  fdTable: Map<number, FdEntry>;
  pageTable: Map<number, PageTableEntry>; // key = vpn（与 ProcessPageTableHandle.pageTable 引用同一个 Map；延迟计数与 isZombie 只存于 Handle）
  pfnToVpn: Map<number, number>; // 反查辅助：同一物理片在本进程内最多映射到一个 vpn（无别名）
  vpnBitmap: Uint32Array;        // 私有 vpn 号段（1..399999）占用位图，解绑归还、按最低连续可用位分配复用
  privateBlocks: Set<number>;    // 本进程拥有的非共享块 blockId（释放时同步删除；与栈块共用统一幂等释放入口）
  kseIds: number[];              // 所属内核实体 KSE 列表
  mutexHeld: Set<string>;        // 派生汇总视图（由本进程 KSE/UCB 的 heldMutexIds 汇总，仅供 UI 展示；退出判据看锁表 ownerTag）
  cpuTimeUsedTicks: number;
  diskIoBlockTotalTicks: number; // 进程所有 KSE 处于 DISK_IO 的 KSE-tick 累计
  netBlockTotalTicks: number;    // 进程所有 KSE 处于 NET_POLL 的 KSE-tick 累计
  exitTick: number | null;
  deadlineMissCount: number;
  scriptData: Record<string, unknown>;
}

export interface KSE {
  kseId: number;
  pid: number;
  model: 'KTHREAD' | 'KLT' | 'LWP' | 'PROCESS_MAIN';
  state: TaskState;
  priority: number;
  cpuId: number;                 // -1 表示当前不在核上
  remainingQuantumTicks: number;
  kernelDebtTicks: number;       // 上下文切换/同步整理欠下的 CPU tick，调度到时先扣此债务再执行指令
  blockReason: BlockReason;
  blockUntilTick: number;
  blockedOnBehalfOfUtid: number | null; // ULT 阻塞宿主时记录真正发起 syscall 的 UCB；唤醒时保留不清零，直到该 UCB execContext 收尾完成后才清 null
  waitingMutexId: string | null;
  heldMutexIds: Set<string>;     // 本 KSE 当前持有的互斥锁 mutexId 集合（退出持锁检查唯一依据）
  kernelStackBlockId: number;    // 16KB（4 片）内核栈块 ID，KSE 退出时释放并解绑内核映射
  userStackBlockId: number;      // KLT 与执行用户脚本的主 KSE 为 2 片用户栈块 ID；纯 KTHREAD 与 LWP 载体为 0
  execContext: ExecContext;
  ultDispatcherPid: number | null;
  worldDriven?: boolean;         // true=世界层通道代表 KSE：固定 state='BLOCKED'、blockReason='WORLD_CHANNEL'、blockUntilTick=-1，不进 CPU 就绪队列、不参与常规 stepContext 与上下文切换
}

export interface UCB {
  utid: number;
  pid: number;
  model: 'ULT' | 'FIBER';
  boundKseId: number;
  state: TaskState;
  blockReason: BlockReason;      // UCB 级阻塞原因（区分用户级 SLEEP 与连带/内核阻塞）
  blockUntilTick: number;        // UCB 级定时唤醒 tick（用户级 SLEEP 用）
  priority: number;
  heldMutexIds: Set<string>;     // 本 UCB 当前持有的互斥锁 mutexId 集合（ULT 持锁退出同样触发 ORPHANED 告警）
  userStackBlockId: number;      // ULT（含 LWP 承载 UCB）为 2 片用户栈块 ID；Fiber 恒为 0
  execContext: ExecContext;
  carrierBlockedCascade: boolean;
}

export interface CallFrame {
  func: string;                  // 调用方函数名
  returnPc: number;              // 返回到调用方函数静态指令数组中的下一条指令下标
}

export type PendingOp =
  | { kind: 'MALLOC_RETRY'; sizeBytes: number; saveAs: string; isShared: boolean; retriesLeft: number; resumePc: number }
  | {
      kind: 'BLOCKING_SYSCALL';
      opSeq: number;
      syscallName: 'IO_READ' | 'SOCK' | 'LOCK' | 'SEM_WAIT' | 'POP_Q';
      argSnapshot: Record<string, string | number | boolean | null>;
      saveResultAs?: string; // 结果写回 localVars 的变量名；POP_Q 发起时把 instr.saveAs 存入本字段
      resumePc: number;
      pendingResult: number | null; // 仅结果投递类使用（IO_READ/SOCK/LOCK/SEM_WAIT）；POP_Q 现场消费类恒为 null
    }
  | {
      kind: 'SPAWN_STACK_RETRY';
      opSeq: number;
      spawnKind: 'PROCESS' | 'KLT' | 'LWP' | 'ULT';
      request: Record<string, string | number | boolean | null>;
      nextOrdinal: number;
      remaining: number;
      resumePc: number;
    }
  | null;

export interface ExecContext {
  pc: number;                    // 当前正在执行的指令在 currentFunc 静态指令数组中的下标
  currentFunc: string;
  localVars: Map<string, number>;// 本执行流共享的句柄变量表（同流各函数调用共享；模板约定各函数临时句柄变量名带函数前缀不互撞）
  callFrames: CallFrame[];       // CALL/RETURN 调用帧栈：CALL 压入 {func: currentFunc, returnPc: pc+1}，RETURN 弹出恢复
  pendingOp: PendingOp;          // 未完成操作的参数与恢复收尾状态
  nextOpSeq: number;              // 每个执行流单调递增，防止重复提交同一阻塞副作用
  logicalTaskOrdinal: number;     // 逻辑任务无碰撞序号（外部/脚本派生见 3.3，世界通道任务由计划器预分配）
  siteCallCounts: Map<string, number>; // 各 allocSiteId 在本执行流内已发起的 MALLOC 宏次数（进入宏 +1，OOM 重试不加）
  currentAllocRefTick: number;    // 当前 MALLOC 宏首次尝试 tick（OOM 重试不更新，供 Oracle 计划纯函数使用；非宏期间为 0）
  lastSyscallResult: number;     // 最近一次系统调用返回码（成功 >=0 或 blockId/fd；EAGAIN 固定为 -11，非阻塞脚本可读）
  rngState: number;              // 该执行流独立的 32 位随机状态（初值由 mixLogicalSeed(rootSeed, arrivalSeq, spawnOrdinalWithinTask) 派生，见 3.3）
}

export type ZoneId = string;
export type LifeBucket = 'UFAST' | 'FAST' | 'NORMAL' | 'SLOW' | 'USLOW'; // classBucket 五档全集，兼容 K=5

export interface ZoneConfig {
  id: ZoneId;
  labelName: string;           // 如 '快区(短寿命)'
  shortName: string;           // '快' / '普通' / '慢'
  colorHex: string;
  classBucket: LifeBucket;
  neutralScorePermille: number;// 置信度收缩时的中性参考分（按区配置，绝不写死 Z_NORMAL，K=2 无普通区时同样适用）
}

export interface SlabPageInfo {
  pfn: number;                 // 物理页片号
  ownerZone: ZoneId;           // 当前归属的寿命标签区（G1/G2/G6 全局混放模式下固定为 'GLOBAL'）
  ownerPid: number;            // 非共享私有页为具体 PID（页内只装该进程私有块）；共享 Slab 页固定为 -1
  isSharedPage: boolean;       // true=共享对象页（禁止跨槽合并腾空）；false=私有页
  pageKind: PageKind;          // 'USER_PRIVATE' | 'USER_SHARED' | 'KERNEL'：选页候选过滤直接按本字段匹配，无需扫描页内块反查
  slotSize: number;            // 本片唯一尺寸档（64/128/256/512/1024/2048）
  totalSlots: number;          // 总槽数（64/32/16/8/4/2）
  liveSlots: number;           // 当前存活槽位数（>=1；一旦归 0 立即销毁本结构并按 poolMode 归还：G3 回本区 privateFreePfns、其余模式回公共 FreePool）
  pinnedSlotCount: number;     // 页内 dmaPinCount > 0 的存活槽位数（整数，初始 0；只在单块 dmaPinCount 发生 0→1 或 1→0 跳变时增减，> 0 禁止本片参与合并腾空）
  slotBlocks: Int32Array;      // 每个槽对应的存活 blockId（空槽为 0，blockId 从 1 起编号）
  clusterSiteId: string;       // 本片建立时触发领片的首个块的 allocSiteId（用于同代码上下文聚簇索引）
  pageLifeClass: LifeClass;    // 本片建立时的推断寿命档（含 UNKNOWN；选页对所有档位一律做 pageLifeClass === lifeClass 硬过滤）
  lastTouchTick: number;
}

export type AllocChannel = 'BUSINESS' | 'USER_STACK' | 'KERNEL_STACK' | 'KERNEL_BUFFER';

export interface BlockRecord {
  blockId: number;             // 全局唯一块号/句柄 ID，从 1 开始（0 为无效句柄哨兵）
  ownerPidForMapping: number;  // 创建/属主进程 PID（共享页上的块记录创建属主 pid 仅供参考；内核块为 0）
  mappingScope: 'PROCESS' | 'KERNEL_SHARED' | 'KERNEL'; // 本块 vaddr 查哪张映射表（3.7 第 6 条）：私有查所属进程页表，共享查全局共享页表，内核块查 kernelPageTable
  creatorKseId: number;        // 发起申请的 KSE ID
  creatorUtid: number | null;  // 若由 UCB 发起记录其 utid
  handleHolders: Set<string>;  // 当前合法持有该句柄的执行流标签集合（所有权移交语义下大小恒为 1；用于 sys_free 权限判定）
  sizeBytes: number;           // 有效载荷字节数
  isSlabSlot: boolean;         // true=多槽 Slab 页内一个槽；false=独占整片组
  slotSize: number;            // isSlabSlot 时为页尺寸档；否则为 4096 * npages
  slotIndex: number;           // 槽序号（非槽记 0）
  vaddr: number;               // 当前逻辑起始虚拟地址：小槽为 vpn*4096 + slotIndex*slotSize；独占组为 vpnBase*4096
  pfns: number[];              // 占用物理页片列表：槽对象固定为 [pfn]；独占组长度为 npages（离散 PFN）
  vpnBase: number;             // 起始虚拟页号 = Math.floor(vaddr / 4096)（任何修改 vaddr 的操作必须同步更新本字段！）
  vpnCount: number;            // 占用连续虚拟页数（小槽恒为 1，独占组为 npages）
  zoneId: ZoneId;              // 当前所属寿命标签区（G1/G2/G6 全局混放模式固定为 'GLOBAL'）
  isShared: boolean;           // 是否共享块（映射走 kernelSharedPageTable）
  isKernelOwned: boolean;      // 是否内核所有块（页缓存/Socket 缓冲为 true；内核栈 isKernelStack=true 同时置 isKernelOwned=true；用户栈与用户业务块为 false）
  isKernelStack: boolean;      // 是否内核栈块
  channel: AllocChannel;       // 创建时直接抄 req.channel 终身不变；isBusinessUserBlock(b) 即 b.channel === 'BUSINESS'
  dmaPinCount: number;         // DMA 钉页计数器（初始 0，pin 开始 +1、IRQ1 完成 -1）；钉住状态由 dmaPinCount > 0 派生，不使用布尔量防并发覆盖
  pendingExitReclaim: boolean; // 初始 false；任一路径调 freeBlockInternal（mode='NORMAL'）遇到块 dmaPinCount>0 首次转延迟时置 true（KSE/UCB 单独退出、进程退出均可触发），持有者改 'KERNEL:DEFERRED_RECLAIM'，待 IRQ1 解钉至 0 后由内核回收并复位 false
  refCount: number;            // 句柄引用计数，严格恒等于 handleHolders.size（正常持有为 1，释放后清零置 freed）——注意与 PTE.refCount（页内活槽数）完全不同！
  allocTick: number;
  lastTouchTick: number;
  anchor: AnchorRef | null;
  allocSiteId: string;         // 静态代码上下文标识（不含寿命、不含循环迭代号）
  freed: boolean;
}

export type DecisionReason =
   | 'RC_STACK_INFRA'         // 栈通道走 allocStackGroup 基础设施栈规则
   | 'RC_KERNEL_CACHE'        // 内核缓冲路由当前 fallbackZoneId
  | 'RC_LIFE_SITE_PAGE'      // 寿命选区 + 命中同寿命档且同 allocSiteId 的聚簇页片
  | 'RC_LIFE_ZONE_PARTIAL'   // 寿命选区 + 用该寿命区内同寿命档的其他未满页片
  | 'RC_LIFE_ZONE_NEW'       // 寿命选区 + 从公共池领新片建尺寸档页
  | 'RC_UNKNOWN_NORMAL'      // 寿命 UNKNOWN/拿不准保守进普通区中性页
  | 'RC_DEFRAG_RESCUE'       // FreePool 无新片后通过合并腾空/缓存回收腾出整片成功分配
  | 'RC_STARVE_FAIL';        // 公共池耗尽且救急腾空无效，OOM 返回失败（交解释器固定重试规则）

export interface AllocDecision {
  targetZoneId: ZoneId;      // 主观选定的寿命标签区
  lifeClassUsed: LifeClass;  // 本次实际裁决使用的寿命标签（FAST/NORMAL/SLOW/UNKNOWN），内存层选页过滤与建页唯一来源
  reasonCode: DecisionReason;
  reasonText: string;        // 人话技术理由（显示在右侧决策日志流）
  zoneScores: Record<string, number>; // 各候选寿命区的亲和分（千分制），供展示与调试
  requestPageMerge: boolean; // 是否建议内存层执行一次半满页合并腾空
}

export type MicroInstr =
  | { op: 'CALL'; func: string }
  | { op: 'RETURN' }
  | { op: 'OPEN'; fileKey: string; saveFdAs: string }
  | { op: 'CLOSE'; fdVar: string }
  | { op: 'SOCK'; action: 'LISTEN'|'ACCEPT'|'RECV'|'SEND'|'CLOSE'; nonBlock?: boolean; saveFdAs?: string; saveResultAs?: string }
  | { op: 'MALLOC'; size: number; saveAs: string; shared?: boolean } // 只有大小，绝无寿命
  | { op: 'TOUCH'; varName: string; costTicks?: number }             // varName 对应句柄为 0 时为空操作
  | { op: 'FREE'; varName: string }                                  // 句柄为 0 时为空操作
  | { op: 'PUSH_Q'; queueName: string; varName: string }
  | { op: 'POP_Q'; queueName: string; saveAs: string }
  | { op: 'LOCK'; mutexName: string }
  | { op: 'UNLOCK'; mutexName: string }
  | { op: 'SEM_WAIT'; semName: string }
  | { op: 'SEM_POST'; semName: string }
  | { op: 'IO_READ'; fdVar: string; size: number; nonBlock?: boolean; pinUserBuf?: boolean; userBufVar?: string; saveResultAs?: string }
  | { op: 'SLEEP'; ticks: number } // 用户级定时让出：ULT 只挂当前 UCB 不连带宿主；KSE 挂自身
  | { op: 'YIELD' }
  | { op: 'LOOP'; times: number; body: MicroInstr[] } // 装载时一次性展开为静态指令序列（不保留运行时循环结构）
  | { op: 'SPAWN_KLT'; scriptFunc: string; count: number }
  | { op: 'SPAWN_ULT'; scriptFunc: string; count: number }
  | { op: 'SPAWN_FIBER'; scriptFunc: string; count: number }
  | { op: 'EXIT' }
  // 注：不提供 FORK_CHILD（模拟系统不实现地址空间复制语义，避免引入未定义的 COW 复杂度）
  ;

export interface LoadedInstr {
  instr: Exclude<MicroInstr, { op: 'LOOP' }>;
  siteTag: string; // 展开前为原始静态指令分配，所有 LOOP 副本共享
}

// ---------- 基础与观测类型 ----------
export interface AnchorRef {
  kind: 'INODE_CACHE' | 'SOCKET_BUF'; // 只保留正文实际使用的两类内核锚点（不含未定义的 FILE_DESC）
  targetId: number;                   // inode 编号或 socket 连接号
}

export type FreeReason = 'SYS_FREE' | 'TIMER_FREE' | 'EXIT_RECLAIM' | 'CACHE_LRU' | 'ANCHOR_CLOSE';

export type MonitorEvent =
  | { type: 'EXEC'; pid: number; programName: string; role: ProcessRole; isKernelProcess: boolean; threadLibKind: ThreadModel; tick: number }
  | { type: 'SPAWN'; pid: number; kseId: number; model: KSE['model']; tick: number }
  | { type: 'SYSCALL'; pid: number; carrierKseId: number; syscallName: string; nonBlock: boolean; tick: number }
  | { type: 'SCHED_STAT'; pid: number; cpuUsedDeltaTicks: number; diskIoBlockedDeltaTicks: number; netBlockedDeltaTicks: number; runQueueWaitTicks: number; windowSpanTicks: number; activeKseCount: number; tick: number } // activeKseCount 为窗口内纳入统计的 KSE 数，供阻塞千分比分母归一
  | { type: 'ALLOC'; blockId: number; pid: number; ownerKseId: number; sizeBytes: number; allocSiteId: string; isShared: boolean; isKernelOwned: boolean; tick: number } // 仅业务用户块发送；栈块/内核页缓存内部领片不发此事件
  | { type: 'FREE'; blockId: number; pid: number; sizeBytes: number; allocTick: number; freeTick: number; reason: FreeReason } // Monitor 凭 blockId 查内部 blockIndex 得 contextKey，无需在此重复带 allocSiteId
  | { type: 'FD_CHANGE'; pid: number; listenFdCount: number; activeSocketFdCount: number; regularFileFdCount: number; tick: number }
  | { type: 'KERNEL_TASK'; kseId: number; action: 'FLUSH_PAGE' | 'SCAN_RECLAIM' | 'IDLE_SLEEP'; tick: number }
  | { type: 'QUEUE_TRANSFER'; blockId: number; fromTag: string; toTag: string; pid: number; tick: number }; // 队列句柄换标签事件：UI 动画订阅用，Monitor/ProfileStore 不据此改寿命滑窗

export type BehaviorTag = 'BT_KERNEL_DAEMON' | 'BT_NET_SERVER' | 'BT_SESSION_WORKER' | 'BT_IO_HEAVY_TRANSIENT' | 'BT_BATCH_STREAM' | 'BT_CPU_SUSTAINED' | 'BT_UNKNOWN';

export interface LifecycleEstimate {
  lifeClass: LifeClass;
  behaviorTag: BehaviorTag;
  pFastPermille: number;         // 三项概率之和严格为 1000
  pNormalPermille: number;
  pSlowPermille: number;
  confidencePermille: number;
  effectiveSamples: number;      // 对应公式中的 effTotal
}

// ---------- 内存策略视图与决策类型 ----------
export interface PolicySwitches {
  enable_behavior_trace: boolean;
  enable_online_profile: boolean;
  enable_anchor_bind: boolean;
  enable_context_cluster: boolean;
  enable_compaction: boolean;
}

export interface KernelAllocRequest {
  pid: number;                   // 映射页表归属进程 PID
  kseId: number;                 // 发起 KSE
  creatorUtid: number | null;
  sizeBytes: number;
  isShared: boolean;
  isKernelOwned: boolean;
  isKernelStack: boolean;
  channel: AllocChannel;
  allocSiteId: string;
  anchor: AnchorRef | null;
  tick: number;
} // 无任何寿命或场景标签字段

export interface ZoneSummary {
  zoneId: ZoneId;
  ownedCount: number;                        // 当前名下非空页片数 n_z
  privateFreeCount?: number;                 // 仅 G3 固定配额模式返回：本区私有空闲片数（供 G3_QUOTA 份额条绘制）
  infrastructureInUseCount?: number;         // 仅 G3 固定配额模式返回：本区 privateFreePfns 借给基础设施栈尚未归还的片数（G3 份额条第三段，保证段宽和=4096）
  slabPageCount: number;                     // 当前非共享 Slab 页总数（供压力微调）
  retainedPermille: number;                  // 当前非共享半满滞留页比例千分比
  partialPagesByClass: Record<string, number>; // slotSize 字符串 -> 未满 Slab 页数
  clusterSiteCounts?: Record<string, number>; // 【D2 软冻结期只增可选字段，§6.2 L964 聚簇加分证据】key=`${slotSize}:${lifeClass}:${allocSiteId}`、value=本区该寿命档同站点未满非共享 Slab 页数；缺省视为无跨区证据
}

export interface GlobalPressureView {
  freePoolFrames: number;
  freePoolPermille: number;      // freePoolFrames * 1000 / 4096
  cpuBusyPermille: number;       // 窗口内非空闲核时间占比（含内核债务占用）
  ticksSinceLastCompact: number;
  tick: number;
}

// AllocDecision 统一沿用 6.1 节 export interface AllocDecision 定义，本块不重复声明（避免同模块接口合并歧义）

export interface AllocOutcome {
  ok: boolean;
  blockId: number;               // 失败返回 -1（解释器按固定规则处理为 0 哨兵）
  zoneId: ZoneId | null;
  decision: AllocDecision | null;
}

export interface CompactReport {
  movedSlots: number;            // 本次实际搬移的槽数
  reclaimedPages: number;        // 本次成功腾空归还池的物理页数
  cpuTicksSpent: number;         // 本次消耗的 CPU 成本 tick（= 2 * movedSlots）
}

export interface TickPolicyAdvice {
  suggestCompact: boolean;
  targetZone: ZoneId | 'ALL';
  maxReclaimPages: number;
}

// ---------- 指标与渲染快照类型（字段与 8.2 指标清单一一对应，共 41 个数值字段） ----------
export interface MetricsSnapshot {
  durationTicks: number;
  freePoolFrames: number;
  avgFreePoolPermille: number;
  poolEmptyTimePermille: number;
  admissionRatePermille: number;
  oomRejectCount: number;                  // 仅重试 3 次全败最终写 0 句柄的次数
  initialStarveCount: number;              // sys_alloc 单次返回失败次数（含后续重试成功）
  initialStarveSmall: number;
  initialStarveBig: number;
  oomRejectSmall: number;
  oomRejectBig: number;
  completedTaskCount: number;
  blocksFreedCount: number;                // 用户 sys_free 或世界层 TIMER_FREE 成功正常释放的块数（吞吐配对主指标）
  meanStrandedBytes: number;               // 时间平均滞留字节（非共享 Slab 空槽 + 大对象尾页浪费）
  strandedByteTicksPerFreedBlock: number;  // floor(sumStrandedSampledBytes * 16 / max(1, blocksFreedCount))
  phaseFlipLag1Ticks: number;              // 由无头评测脚本离线计算填入（非相位场景 -1）
  phaseFlipLag2Ticks: number;
  phaseFlipLagMeanTicks: number;
  strandedWastePermille: number;
  retainedPagePermille: number;
  sizeRoundingWasteBytes: number;          // 期末瞬时尺寸档取整浪费字节
  slabPagesRecycled: number;               // Slab 页完全腾空退出占用态次数
  pageRecycleCount: number;                // 物理页归还公共 FreePool 次数
  movedSlots: number;
  compactCpuTicksSpent: number;
  contextSwitchCount: number;
  ultSwitchCount: number;
  kernelDebtTicksTotal: number;              // 累计内核债务/开销总指标：仅在上面 6.4 规定的“债务/开销产生点”各加一次（还债扣减绝不重复累加）
  carrierBlockCascadeTicks: number;
  crossThreadFreeCount: number;
  interruptCount: number;
  deadlineMissCount: number;
  abnormalLockExitCount: number;
  invalidFreeCount: number;
  invalidLockOpCount: number;              // 非持有者 UNLOCK 等非法锁操作次数
  kernelStackPagesUsed: number;
  kernelSharedPageCount: number;
  busyFreeCount: number;
  stackPagesInInfrastructurePool: number;   // 期末存活栈块（内核栈+用户栈）占用物理页片总数（G3 下等于 Σ infrastructureInUsePfns）
  spawnStarveRetryTicks: number;             // 因栈片不足推迟 20 tick 栈创建重试累计的等待 tick 数
  spawnPendingAtEnd: number;                 // 期末仍在 pendingSpawnQueue / SPAWN_STACK_RETRY 中未完成的待创建请求项数
}

export interface MemoryRenderSnapshot {
  layoutMode: 'ZONES' | 'GLOBAL_POOL' | 'G3_QUOTA'; // 分别对应寿命分区份额条、两段全局混放条、G3 配额占用+私有空闲份额条
  zoneIndex: Uint8Array;        // 4096 项：255=FreePool，254=owner=-2 全局占用，0..K-1=zones 数组索引
  fillPermille: Uint16Array;    // 【Uint16Array，切勿用 Uint8Array】存 0..1000 千分比，Uint8Array 会在 256 处溢出回绕！
  flagBits: Uint8Array;         // 位标志：1=内核栈、2=DMA 钉住(pinnedSlotCount>0)、4=共享 Slab 页、8=G3 区私有空闲页、16=G3 基础设施借用栈页（8 与 16 由 pfn 是否属于 privateFreePfns / infrastructureInUsePfns 实时派生，因两集合互斥故位 8 与位 16 绝不同时点亮）
}

// ---------- G5 序号查询、内核构造选项与解释器执行宿主契约（types.ts 统一定义） ----------
export type CurrentAllocOrdinalQuery = (
  allocSiteId: string,
) => { logicalTaskOrdinal: number; siteCallOrdinalInTask: number; refTick: number } | null;

export interface KernelOptions {
  decideAllocationOverride?: (
    req: KernelAllocRequest,
    zones: ZoneSummary[],
    pressure: GlobalPressureView,
    queryCurrentOrdinals: CurrentAllocOrdinalQuery, // 第 4 参注入查询函数：runner 闭包无需接触 Kernel 内部 MemoryDeps
  ) => AllocDecision;
  backgroundDaemons?: boolean;                     // 默认 true；全回收测试传 false 使用裸内核夹具
}

export type SyscallInstr = Exclude<
  LoadedInstr['instr'],
  { op: 'CALL' } | { op: 'RETURN' } | { op: 'TOUCH' } | { op: 'SLEEP' } | { op: 'YIELD' } | { op: 'EXIT' }
>; // interpreter 经 host.syscall 下发的系统调用指令（已排除控制流/定时/纯本地指令，保留精确判别联合）

export type SyscallStepStatus = 'ADVANCE' | 'BLOCKED' | 'RETRY_OOM';
// ADVANCE：同步完成（含非阻塞 EAGAIN，解释器对 lastSyscallResult===-11 的非阻塞调用再执行一次用户态 YIELD）；
// BLOCKED：已进入阻塞或 pending 挂起，pc 不推进（唤醒恢复由恢复收尾分支负责推进 resumePc）；
// RETRY_OOM：MALLOC 底层本次 sysAlloc 失败，解释器按 3.5.3 写 MALLOC_RETRY pendingOp 并调 host.sleep(ctx, 20)。

export interface ExecHost {                        // world/interpreter.ts（04）唯一依赖宿主接口（01 kernel.ts 总装层绑定桥闭包，分发到 04 syscall.ts）
  syscall(ctx: ExecContext, call: SyscallInstr): SyscallStepStatus;
  sleep(ctx: ExecContext, ticks: number): void;    // 用户级 SLEEP：01 宿主桥调 02 调度/同步逻辑挂起当前执行实体（写 blockReason='SLEEP'、blockUntilTick=now+ticks；ULT 只挂当前 UCB 不连带宿主；MALLOC 20 tick 重试也走它）
  yieldUser(ctx: ExecContext): void;               // 用户态 YIELD：ULT/Fiber 回各自就绪队列、KSE 让出剩余预算，不进内核切换计数
  touch(blockId: number): void;                    // 刷新块 lastTouchTick（0 或不存在句柄幂等 no-op）
  reportMacroOomReject(sizeBytes: number): void;   // 内部桥接调 memory.recordMacroOomReject(sizeBytes)，解释器（04）绝不直接改 03 指标字段
}

export interface IMemoryManager {
  sysAlloc(req: KernelAllocRequest, opts?: { skipKseDebtCharge?: boolean }): AllocOutcome; // opts.skipKseDebtCharge 仅供世界层 execWorldLogicalAlloc 内部桥传 true，用户 syscall 总线不传
  sysFree(actorPid: number, actorKseId: number, actorUtid: number | null, blockId: number, tick: number): boolean; // 用户态唯一释放入口，固定 reason='SYS_FREE'
  pinBufferForDma(blockId: number, tick: number): boolean; // 04 DMA 直写 pin 调用入口：03 内部校验未释放且 channel==='BUSINESS' 后 dmaPinCount+1（0→1 且 Slab 槽时同步页 pinnedSlotCount+1），返回是否成功
  completeDmaIo(pinnedBufBlockId: number, pinPfn: number, tick: number): void; // 04 在 IRQ1 到期时调用：03 内部防御性解钉、减页 pinnedSlotCount（仅 Slab 且 1→0 跳变），并在 pendingExitReclaim 时执行 completeDeferredReclaim 收尾
  releaseNaturalByTimer(blockId: number, expectedOwnerTag: string, tick: number): boolean; // 世界层自然到期内部接口（仅 S4/S6 定时器调）：内部校验 !freed 且 handleHolders.has(expectedOwnerTag)，复用 freeBlockInternal 写 reason='TIMER_FREE'；若持有者不符或 dmaPinCount>0 返回 false 且不改任何状态、不置 pendingExitReclaim、不计 invalidFreeCount
  kernelFreeInternal(blockId: number, tick: number, reason: 'CACHE_LRU' | 'ANCHOR_CLOSE' | 'EXIT_RECLAIM'): boolean; // 内部幂等释放，断言 isKernelOwned 或属于退出清理块
  releaseProcessResources(pid: number, tick: number): number;
  drainGlobalQueues(tick: number): number; // 测试/收尾清场：释放 03 的 queueBuffers 中全部未消费驻留块并清空 FIFO（同步清 holderBlocks 的 QUEUE: 桶），返回回收块数
  pushQueue(queueName: string, senderTag: string, blockId: number, tick: number): { ok: boolean; reason?: 'BUSY' | 'INVALID' }; // 03 内队列 FIFO 与换标签唯一入口：校验持有者 handleHolders.has(senderTag)、channel==='BUSINESS'、dmaPinCount===0 后 setSoleHolder 到 QUEUE: 标签并经 deps.emitMonitorEvent 发 QUEUE_TRANSFER
  popQueueForReceiver(queueName: string, receiverTag: string, receiverPid: number, tick: number): { status: 'OK' | 'INCOMPATIBLE' | 'EMPTY'; blockId: number }; // 初始 POP_Q 与恢复收尾统一调用：内部走 popOneForReceiver 并同步 holderBlocks；INCOMPATIBLE 已由 03 移回 FIFO 队尾并计 invalidFreeCount
  compact(targetZone: ZoneId | 'ALL', maxReclaimPages: number, callerKseId: number, isEmergency: boolean): CompactReport;
  getFreePoolFrames(): number;
  getZoneOwnedFrames(): Record<ZoneId, number>;
  getZoneSummaries(): ZoneSummary[];
  getMetricsSnapshot(): MetricsSnapshot;   // phaseFlipLag* 三个字段由外层实验器写入 Metrics 汇总对象，内核内默认 -1
  getRenderSnapshot(): MemoryRenderSnapshot; // 无头跑批模式禁止逐帧调用
  getBlockLocation(blockId: number): { pfns: number[]; slotIndex: number; zoneId: ZoneId; vaddr: number } | null;
  getDeferredBlockCount(): number;        // 只读诊断：内部 deferredBlockIds 当前大小（全回收测试断言 === 0，无需公开内部 Set）
  getHolderBlockCount(holderTag: string): number; // 只读诊断：holderBlocks.get(holderTag)?.size ?? 0（供退出回收与索引一致性测试查询）
  getInfraBorrowCountByZone(): Record<string, number>; // 只读诊断副本：G3 各区 infrastructureInUsePfns.size 映射（非 G3 全 0），供测试核对原池借还
  recordMacroOomReject(sizeBytes: number): void; // 宏 OOM 拒绝唯一记账入口：内部 oomRejectCount += 1 并按 sizeBytes<=2048 累加 oomRejectSmall/oomRejectBig；仅 1+3 次全败时由解释器（经 ExecHost）或世界层调用
  verifyInvariants(mode: 'fast' | 'deep'): string[];
}

// MemoryManager 构造注入依赖（由 01 kernel.ts 总装层注入，03 绝不反向 import 01/02/04 内部文件）：
export interface ProcessPageTableHandle {
  pid: number;                     // 所属进程 PID（IRQ1 延迟收尾按 b.ownerPidForMapping 找回本句柄）
  pageTable: Map<number, PageTableEntry>; // 与 PCB.pageTable 同一 Map 引用
  pfnToVpn: Map<number, number>;   // 与 PCB.pfnToVpn 同一 Map 引用
  vpnBitmap: Uint32Array;          // 与 PCB.vpnBitmap 同一数组引用
  deferredMappingCount: number;    // 【全系统唯一存储处，PCB 不再存同名字段】仅 mappingScope==='PROCESS' 块首次转延迟时 +1、IRQ1 解绑后 -1
  isZombie: boolean;               // 进程已退出但仍有映射保留（不可调度，PCB.state 仍为 'TERMINATED'）
  isDestroyed: boolean;            // 私有页表已销毁并释放 VPN 资源后置 true（防重复销毁）
}

export interface MemoryDeps {
  isAnchorReclaimEnabled(): boolean;                           // 总装层返回当前策略 switches.enable_anchor_bind
  poolMode: 'GLOBAL' | 'G3_QUOTA' | 'LIFETIME_ZONES';           // 构造期注入只读配置，与 6.5 配对表一致；切策略重建 MemoryManager 时按新策略重新传入
  fallbackZoneId: ZoneId;                                      // K=2 为 Z_SLOW，K=3/5 为 Z_NORMAL
  getPolicySwitches(): Readonly<PolicySwitches>;                // 强类型开关视图，禁止宽泛 Record<string, boolean>（开关名拼错编译期即报错）
  emitMonitorEvent(ev: MonitorEvent): void;                     // 03 向 Monitor/UI 上报 ALLOC/FREE/QUEUE_TRANSFER 的唯一注入回调；总装层（01）单路绑定，03 不 import policy 内部 Monitor 文件
  getCurrentAllocCallOrdinals: CurrentAllocOrdinalQuery;        // 显式接收 allocSiteId 参数：bridgeCallKey 非 null 返回世界任务三元组；否则读当前脚本 ctx.logicalTaskOrdinal、ctx.siteCallCounts.get(allocSiteId) ?? 0 与 ctx.currentAllocRefTick；普通策略组不读取
  decideAllocation(req: KernelAllocRequest, zones: ZoneSummary[], pressure: GlobalPressureView): AllocDecision;
  reclaimCleanPageCache(targetFrames: number): number;         // 指向 04 的 devices.ts：04 内按 LRU 选干净未钉住项，先删 pageCache 索引再调 kernelFreeInternal
  getProcessPageTable(pid: number): ProcessPageTableHandle;   // 03 统一维护页表、反查表、VPN 位图和延迟映射计数
}

export interface IPolicyEngine {
  onKernelEvent(ev: MonitorEvent): void; // 03 侧策略/画像唯一事件入口（内部转 LifecycleMonitor/ProfileStore）；总装层禁止再绕过它直调 Monitor 造成双喂
  decide(req: KernelAllocRequest, zones: ZoneSummary[], pressure: GlobalPressureView): AllocDecision; // 内部调用唯一权威 selectZone（G3/G4 同函数）
  onTick(tick: number): TickPolicyAdvice;
  getEstimateForPid(pid: number): LifecycleEstimate | null;
  getEstimateForContext(allocSiteId: string, isShared: boolean, isKernelOwned: boolean, tick: number): LifecycleEstimate;
  getProfileStats(): { trackedContexts: number; totalLifetimeClosed: number };
}
