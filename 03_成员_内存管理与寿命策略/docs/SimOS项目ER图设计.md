# SimOS 项目 ER 图设计

> 依据当前仓库的公共契约与运行时实现绘制：`types.ts`、`memory/manager.ts`、`memory/invariants.ts`、`policy/profile_store.ts`、`devices.ts`、`world/scenario_types.ts` 与 `batch_types.ts`。
>
> SimOS 是内存中的操作系统仿真器，并非关系数据库。下图的“实体—关系”用于表达对象生命周期和引用完整性；`PFN`、`VPN`、`execTag` 等值关系不会被误解为数据库外键。

## 1. 阅读约定

| 记号 | 含义 |
| --- | --- |
| `PK` / `FK` | 主标识 / 逻辑引用标识 |
| `||`、`o|` | 恰好一个 / 零或一个 |
| `o{`、`|{` | 零或多个 / 一个或多个 |
| 虚体 `HOLDER_TAG` | 多态持有者标签的归一化视图，不是实际存储的表 |
| 虚线语义 | Mermaid 不支持虚线 ER 边；图中带“弱关联 / 多态 / 按类型生效”的关系均按逻辑引用理解 |

## 2. 主 ER：进程、执行流、地址空间与页片池

```mermaid
erDiagram
    PROCESS ||--o{ KSE : "拥有内核调度实体"
    PROCESS ||--o{ UCB : "拥有用户级执行流"
    KSE ||--o{ UCB : "boundKseId 承载"
    KSE ||--|| EXEC_CONTEXT : "持有执行上下文"
    UCB ||--|| EXEC_CONTEXT : "持有执行上下文"

    PROCESS ||--o{ FD_ENTRY : "fdTable"
    FD_ENTRY }o--o| VIRTUAL_INODE : "FILE 类型指向"
    VIRTUAL_INODE ||--o{ PAGE_CACHE_ENTRY : "按 inode+pageIdx 缓存"
    BLOCK_RECORD ||--o| PAGE_CACHE_ENTRY : "缓存块内容"

    PROCESS ||--o{ MUTEX_RECORD : "pid 作用域互斥锁"
    HOLDER_TAG ||--o{ BLOCK_RECORD : "当前唯一持有者"
    HOLDER_TAG }o--o{ MUTEX_RECORD : "ownerTag 或 waitQueue"
    KSE |o--o| HOLDER_TAG : "KSE execTag 对应"
    UCB |o--o| HOLDER_TAG : "UCB execTag 对应"
    GLOBAL_QUEUE |o--o| HOLDER_TAG : "QUEUE:name 对应"

    PROCESS ||--|| PROCESS_ADDRESS_SPACE : "私有地址空间"
    PROCESS_ADDRESS_SPACE ||--o{ PTE : "vpn 到 pfn"
    GLOBAL_MAPPING_TABLE ||--o{ PTE : "SHARED 或 KERNEL"
    PTE }o--|| PHYSICAL_FRAME : "pfn"

    PAGE_POOL ||--|{ PHYSICAL_FRAME : "统一管理 4096 片"
    PAGE_POOL ||--o{ ZONE : "寿命区配置"
    PHYSICAL_FRAME ||--o| SLAB_PAGE : "可格式化为"
    ZONE |o--o{ SLAB_PAGE : "分区模式归属"
    SLAB_PAGE |o--|{ BLOCK_RECORD : "slotBlocks 槽位"
    BLOCK_RECORD }o--o{ PHYSICAL_FRAME : "pfns 物理片组"
    BLOCK_RECORD }o--o{ PTE : "按 vaddr/vpnBase 解析"
    PROCESS |o--o{ BLOCK_RECORD : "创建者或私有归属"

    PROCESS {
        int pid PK
        int ppid "父进程；根进程为 0"
        string programName
        string role "APP/DAEMON/SYSTEM/KERNEL_DAEMON"
        bool isKernelProcess
        string state "NEW/READY/RUNNING/BLOCKED/TERMINATED"
        int priority
        int exitTick
    }

    KSE {
        int kseId PK
        int pid FK
        string model "KTHREAD/KLT/LWP/PROCESS_MAIN"
        string state
        int priority
        int cpuId
        int kernelDebtTicks
        string blockReason
        int kernelStackBlockId FK
        int userStackBlockId FK
        bool worldDriven
    }

    UCB {
        int utid PK
        int pid FK
        int boundKseId FK
        string model "ULT/FIBER"
        string state
        string blockReason
        int priority
        int userStackBlockId FK
        bool carrierBlockedCascade
    }

    EXEC_CONTEXT {
        int pc
        string currentFunc
        int logicalTaskOrdinal
        int nextOpSeq
        int allocRefTick
        int lastSyscallResult
        int rngState
        string pendingOpKind "可为空或阻塞/重试状态"
    }

    HOLDER_TAG {
        string tag PK "pid:kse / pid:uX / QUEUE:name / KERNEL:ANCHOR / KERNEL:DEFERRED_RECLAIM"
        string kind "概念多态类型"
    }

    MUTEX_RECORD {
        string mutexId PK "pid:mutexName"
        string ownerTag "可空；执行流标签"
        string state "FREE/HELD/ORPHANED"
        string waitQueue "按 FIFO 保存 execTag"
    }

    FD_ENTRY {
        int fd PK "与 pid 组成复合标识"
        int pid FK
        string kind "FILE/SOCKET_LISTEN/SOCKET_CONN"
        int targetId "inodeId 或 socketId"
        int refCount
        bool nonBlocking
        int openTick
    }

    VIRTUAL_INODE {
        int inodeId PK
        string pathLabel
        int sizeBytes
        int inodeOpenCount
    }

    PAGE_CACHE_ENTRY {
        string pageCacheKey PK "inodeId:pageIdx"
        int blockId FK
        int lastAccessTick
        bool dirty
        int pinCount
        bool ready
    }

    PROCESS_ADDRESS_SPACE {
        int pid PK
        string vpnDomain "1..399999"
        int deferredMappingCount
        bool isZombie
        bool isDestroyed
    }

    GLOBAL_MAPPING_TABLE {
        string scope PK "KERNEL_SHARED 或 KERNEL"
        string vpnDomain "700000..999999 或 400000..699999"
    }

    PTE {
        int vpn PK
        int pfn FK
        int refCount "页内活槽数；Frame-Group 为 1"
        string zoneTag
    }

    PAGE_POOL {
        int totalFrames "默认 4096"
        string poolMode "GLOBAL/G3_QUOTA/LIFETIME_ZONES"
        int freePoolCount
        int globalOwnedCount
        int pageRecycleCount
    }

    PHYSICAL_FRAME {
        int pfn PK "0..4095"
        int owner "-1空闲/-2全局占用或区下标"
        int fillPermille "由活槽数实时计算"
        int flagBits "栈/DMA/共享/G3私有/基础设施借用"
    }

    ZONE {
        string zoneId PK "Z_FAST/Z_NORMAL/Z_SLOW 等"
        string classBucket "UFAST/FAST/NORMAL/SLOW/USLOW"
        int neutralScorePermille
        int ownedCount "仅非空页"
        int privateFreeCount "仅 G3"
        int infrastructureInUseCount "仅 G3"
    }

    SLAB_PAGE {
        int pfn PK "同时是 PHYSICAL_FRAME.pfn"
        string ownerZone
        int ownerPid "共享页固定为 -1"
        string pageKind "USER_PRIVATE/USER_SHARED/KERNEL"
        int slotSize
        int totalSlots
        int liveSlots
        int pinnedSlotCount
        string clusterSiteId
        string pageLifeClass
    }

    BLOCK_RECORD {
        int blockId PK "句柄；0 为无效哨兵"
        int creatorKseId FK
        int creatorUtid FK "可空"
        string mappingScope "PROCESS/KERNEL_SHARED/KERNEL"
        int sizeBytes
        bool isSlabSlot
        int slotSize
        int slotIndex
        int vaddr "当前虚拟起始地址"
        int vpnBase
        int vpnCount
        string zoneId
        bool isShared
        bool isKernelOwned
        bool isKernelStack
        string channel "BUSINESS/USER_STACK/KERNEL_STACK/KERNEL_BUFFER"
        int dmaPinCount
        bool pendingExitReclaim
        int refCount "句柄引用数，与 PTE.refCount 不同"
        int allocTick
        string allocSiteId
    }

    GLOBAL_QUEUE {
        string queueName PK
        string ownerTag "固定为 QUEUE:queueName"
        int length "queueBuffers 中的 FIFO 块数"
    }
```

### 2.1 主图中容易混淆的关系

| 关系 | 准确解释 |
| --- | --- |
| `KSE/UCB ||--|| EXEC_CONTEXT` | 每个 KSE 或 UCB 恰有一个执行上下文；两者是互斥的上下文宿主，不是同一个上下文同时属于两者。 |
| `BLOCK_RECORD *--* PHYSICAL_FRAME` | `pfns[]` 的逻辑多对多。Slab 槽只对应一个页片；Frame-Group 块可占多个离散页片。 |
| `BLOCK_RECORD *--* PTE` | 条件关系：Slab 块通过共享 PTE 的页内偏移访问；Frame-Group 通过连续多 PTE 访问。PTE 不存 `blockId` 或页内偏移。 |
| `SLAB_PAGE |o--|{ BLOCK_RECORD` | 只有 `isSlabSlot=true` 的块属于 Slab 页槽位；Frame-Group 块无 `SlabPageInfo`。非空 Slab 页至少有一个活槽。 |
| `ZONE |o--o{ SLAB_PAGE` | 仅寿命分区策略生效；G1/G2/G6 的 `ownerZone=GLOBAL` 不对应实际寿命区。 |
| `HOLDER_TAG ||--o{ BLOCK_RECORD` | 存活块恰有一个当前持有标签；标签可为 KSE、UCB、全局队列或两个内核哨兵标签。 |
| `HOLDER_TAG *--* MUTEX_RECORD` | `ownerTag` 是零或一个持有者，`waitQueue[]` 是有序等待者集合；通过字符串标签多态引用 KSE/UCB。 |
| `FD_ENTRY o--o VIRTUAL_INODE` | 仅普通文件 fd 指向 inode；Socket fd 的 `targetId` 指向网络对象，不复用 inode 关系。 |
| `BLOCK_RECORD ||--o| PAGE_CACHE_ENTRY` | 一个页缓存项必须引用一个内核缓存块；同一个块在 A 侧 `pageCache` 中至多有一个索引项。 |

### 2.2 不应下沉为外键的运行时约束

- `owner[pfn]` 是整数编码：`-1` 空片、`-2` 全局占用、`0..K-1` 为 `zones[]` 下标；字符串区名只存于 `SlabPageInfo.ownerZone`、`BlockRecord.zoneId` 与 `PTE.zoneTag`。
- `BlockRecord.refCount` 表示句柄持有者数；`PTE.refCount` 表示页内活槽/映射数，两者不是同一个计数。
- `dmaPinCount>0` 的块不能释放或合并；`pendingExitReclaim` 表示已转入 `KERNEL:DEFERRED_RECLAIM` 等待 IRQ1 解钉。
- G3 下 `privateFreePfns`、`ownedPfns`、`infrastructureInUsePfns` 三集合互斥并满足配额守恒；公共 `FreePool` 恒为空。

## 3. 辅助 ER：生命周期学习与分配决策

```mermaid
erDiagram
    PROCESS ||--o| OBSERVED_PROCESS_PROFILE : "内核行为观测"
    PROCESS |o--o{ PROFILE_CONTEXT : "lastPid 弱关联"
    PROFILE_CONTEXT ||--o{ IN_FLIGHT_OBSERVATION : "activeInFlight"
    BLOCK_RECORD ||--o| IN_FLIGHT_OBSERVATION : "在途业务块"
    PROFILE_CONTEXT |o--o{ ALLOC_DECISION_EVENT : "上下文后验估计"
    OBSERVED_PROCESS_PROFILE |o--o{ ALLOC_DECISION_EVENT : "行为先验"
    ZONE ||--o{ ALLOC_DECISION_EVENT : "targetZoneId"
    BLOCK_RECORD |o--o| ALLOC_DECISION_EVENT : "成功分配的结果"

    OBSERVED_PROCESS_PROFILE {
        int pid PK
        string programName
        string role
        bool isKernelProcess
        int ageTicks
        int listenFdCount
        int activeSocketFdCount
        int regularFileFdCount
        int diskIoBlockedPermille
        int netBlockedPermille
        int avgCpuBurstTicks
        bool isRecurringLoop
        string behaviorTag "按优先级派生"
    }

    PROFILE_CONTEXT {
        string contextKey PK "S|site 或 U|site"
        string allocSiteId
        bool isShared
        int head "32 槽环形队列写指针"
        int windowSamples
        int fastCount
        int normalCount
        int slowCount
        int totalLifetimeClosed
        int nonProfiledFreeCount
        int lastPid
    }

    IN_FLIGHT_OBSERVATION {
        int blockId PK
        string contextKey FK
        int allocTick
        int overdueMidRaw "实时计算"
        int overdueLongRaw "实时计算"
    }

    ALLOC_DECISION_EVENT {
        int eventSeq PK "运行时日志序号；非持久主键"
        int tick
        int pid FK
        string allocSiteId FK
        string targetZoneId FK
        string lifeClass "FAST/NORMAL/SLOW/UNKNOWN"
        string reasonCode
        bool requestPageMerge
        int blockId FK "失败时为 -1"
    }
```

说明：`ALLOC_DECISION_EVENT`、`IN_FLIGHT_OBSERVATION` 与 `ObservedProcessProfile.behaviorTag` 是运行时逻辑视图；源码没有为它们创建独立数据库表。`ContextStat.ring` 保存最近 32 个自然释放样本，`activeInFlight` 是另一张实时表，两者不可合并。

## 4. 辅助 ER：场景计划与实验产物

```mermaid
erDiagram
    SCENARIO_PLAN ||--o{ INITIAL_PROCESS_SPEC : "processes"
    SCENARIO_PLAN ||--o{ INITIAL_THREAD_SPEC : "initialThreads"
    SCENARIO_PLAN ||--o{ SPAWN_PLAN_ITEM : "spawnPlan"
    SCENARIO_PLAN ||--o{ WORLD_CHANNEL_SPEC : "worldChannels"
    SCENARIO_PLAN ||--o{ PLANNED_BATCH : "batchArrivalPlan"
    SCENARIO_PLAN ||--o{ DISK_PHASE_MODIFIER : "diskModifiers"
    SCENARIO_PLAN ||--o{ EXPERIMENT_JOB : "同源输入"
    EXPERIMENT_JOB ||--|| BATCH_RESULT : "单局运行"
    BATCH_RESULT ||--|| METRICS_SNAPSHOT : "期末 41 项指标"
    BATCH_RESULT ||--o{ PHASE_TRACE_POINT : "S6 可选逐 tick 轨迹"
    BATCH_RESULT ||--|| EXPERIMENT_ROW : "扁平化输出"

    SCENARIO_PLAN {
        string scenarioId PK "S1..S6/H-S1/H-S2/CUSTOM"
        string name
        int rootSeed
        int durationTicks
    }

    INITIAL_PROCESS_SPEC {
        int pid PK
        string programName
        string role
        int priority
        int createAtTick
    }

    INITIAL_THREAD_SPEC {
        int ordinal PK
        int pid FK
        string model "KLT/ULT/LWP/FIBER/KTHREAD"
        string scriptFunc
    }

    SPAWN_PLAN_ITEM {
        int emitTick PK
        int ordinal PK
        int pid FK
        string kind
        string scriptFunc
        int count
        int plannedHoldTicks "仅计划场景使用"
    }

    WORLD_CHANNEL_SPEC {
        int pid FK
        string channelTag PK
        string role "main/klt"
    }

    PLANNED_BATCH {
        int emitTick PK
        string channelTag FK
        int itemCount
    }

    DISK_PHASE_MODIFIER {
        int fromTick PK
        int toTick
        int latencyMultiplierPermille
        int pinUserBufPermille
    }

    EXPERIMENT_JOB {
        string jobKey PK "groupId+scenarioId+seed+variantTag"
        string groupId
        string scenarioId FK
        int seed
        int ticks
        int kConfig
        string schedulerAlgorithm
    }

    BATCH_RESULT {
        string runFingerprint PK
        int seed
        int ticks
        string invariantErrors "深度自检错误列表"
    }

    METRICS_SNAPSHOT {
        string runFingerprint PK "与 BATCH_RESULT 一对一"
        int durationTicks
        int admissionRatePermille
        int oomRejectCount
        int meanStrandedBytes
        int retainedPagePermille
        int strandedWastePermille
        int compactCpuTicksSpent
        int kernelDebtTicksTotal
    }

    PHASE_TRACE_POINT {
        int tick PK
        string lifeClass
        string behaviorTag
    }

    EXPERIMENT_ROW {
        string groupId PK
        string scenarioId PK
        int seed PK
        string variantTag PK
        int kConfig
        string schedulerAlgorithm
        string runFingerprint
        int fieldCount "7 标识列 + 41 指标列"
    }
```

## 5. 建议在报告中采用的层级

1. **核心 ER 图（第 2 节）**：用于说明进程/线程、地址空间、页表、页片池与块句柄之间的主数据关系。
2. **寿命策略 ER 图（第 3 节）**：用于解释 `Monitor → ProfileStore → LifecycleEstimate → AllocDecision` 的在线学习闭环。
3. **实验数据 ER 图（第 4 节）**：用于说明同一 `ScenarioPlan` 如何复用于多策略实验，以及 `BatchResult/MetricsSnapshot/ExperimentRow` 的来源。
4. **不把所有运行时数组拆成实体**：`handleHolders`、`pfns[]`、`waitQueue[]`、`ring[32]` 属于聚合内值或有序关联，只有在需要说明多态/多值语义时才归一到 `HOLDER_TAG` 等逻辑视图。
