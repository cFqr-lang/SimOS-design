# SimOS 成员 02 工作区（`02_成员_进程线程与调度`）

负责进程/线程控制块管理（PCB/KSE/UCB）、五态状态机与进程状态派生、全形态线程模型（KTHREAD / KLT / ULT / LWP / Fiber）的两级调度、多核 RR / PRIORITY 调度与上下文切换记账、用户级子时间片与协作式 Fiber 切换、阻塞唤醒、进程内互斥锁 / 计数信号量 / 有界队列等待者队列、孤儿锁与非法解锁诊断、执行流与进程退出时的同步资源清理，以及调度与同步专项单元/集成测试。

## 模块职责与边界（按四人工作包划分）

按照仓库根《技术选型与四人分工.md》与详细设计方案 v2.5.5，全项目成员与工作包**只使用 `01`、`02`、`03`、`04` 编号，废止 A/B/C/D 成员代号**。`a_scheduler.test.ts` 只是历史保留的测试文件名，归 **02** 维护。

| 类别 | 具体范围 |
| --- | --- |
| **02 主责（本目录）** | `src/core/process.ts`（PCB 表与派生态）、`src/core/threads.ts`（KSE/UCB 表与执行上下文初始化）、`src/core/scheduler.ts`（第一级多核 KSE 调度器）、`src/core/ult_dispatch.ts`（第二级 UCB 载体调度器）、`src/core/sync_ipc.ts`（互斥锁/信号量/队列等待队列与退出清理）、`tests/integration/a_scheduler.test.ts`（本组专项测试） |
| **02 不负责（只通过公开接口交互）** | `kernel.ts` tick 主循环与 `types.ts` 公共契约（归 **01**）；`memory/` 与 `policy/`、栈片与业务块的物理分配/解绑/回收、`holderBlocks` 与页表内部账本（归 **03**）；`syscall.ts` 系统调用分支、`devices.ts`、解释器 `interpreter.ts`、负载模板/场景、UI 三视图与跑批器（归 **04**）；根 `package.json`、桌面 Electron 壳与门禁/打包脚本（归 **01**） |
| **跨目录纪律** | 只在本 `02_成员_进程线程与调度` 目录内修改文件；不另建 `package.json`，不复制 `types.ts`；栈与内存物理操作只调用 03 的 `IMemoryManager` 公开接口，不直改内存块表/页表内部字段。 |

### 当前工程布局与引用方式（原地跨包直连，无需手工拷贝合并）

仓库采用**标准根壳层 + 四包模块工作区**结构：桌面壳、门禁与构建配置在仓库根，四个成员模块各自留在编号目录下，通过规范的跨包相对 import 直接引用：

- 01 的 `kernel.ts` 直接引用本目录模块（例如 `import { Scheduler } from '../../../02_成员_进程线程与调度/src/core/scheduler'`），**本目录这 5 个 `.ts` 文件就是运行时唯一生效的源码，没有其它副本**。
- 本目录源码引用的公共类型与随机源来自 01（`../../../01_组长_架构与内核/src/core/types`、`.../prng`）；专项测试引用的 `Kernel` 来自 01、负载模板 `getWorkloadTemplate` 来自 04。
- 日常开发、测试与门禁均在**仓库根目录 `D:\课设\OS-course-design`** 执行，**不要把各目录手工互相覆盖拷贝**；如需合并为单棵工程树，由 01 的根脚本 `scripts/merge_mirror.mjs` 在临时目录自动完成。

---

## 目录结构

```text
02_成员_进程线程与调度/
├── src/
│   └── core/
│       ├── process.ts            # ProcessTable：PCB 创建/查询/删除、PID 分配、PCB 五态优先级派生
│       ├── threads.ts            # newContext 与 ThreadTable：KSE / UCB 实体创建、索引查询、幂等终止
│       ├── scheduler.ts          # Scheduler：第一级多核 KSE 调度（RR / PRIORITY）、时间片与切换判定
│       ├── ult_dispatch.ts       # UltDispatcher + ULT_SUB_QUANTUM_TICKS：第二级 UCB 载体调度与连带阻塞管理
│       └── sync_ipc.ts           # SyncIpc + SemaphoreRecord：互斥锁、信号量、队列等待队列、退出与孤儿锁清理
├── tests/
│   └── integration/
│       └── a_scheduler.test.ts   # 02 专项测试文件（26 个单元/集成/边界回归用例）
└── README.md                     # 本模块功能说明文档（本文件）
```

---

## 一、核心机制总览

### 1.1 两级调度模型（第一级 KSE 调度 vs 第二级 UCB 调度）

| 层级 | 负责模块 | 调度对象 | 时间片/切换规则 | 切换开销 |
| --- | --- | --- | --- | --- |
| **第一级（内核级）** | `Scheduler`（`scheduler.ts`） | 内核可调度实体 `KSE`（含 `KTHREAD`、主 KSE、`KLT`、`LWP` 载体、ULT/Fiber 的宿主 KSE） | `RR` 时间片轮转；`PRIORITY` 数值小者优先 + 优先级抢占，同优先级内 FIFO/RR；**严禁 MLFQ** | 真实上下文切换：`Scheduler` 累加 `contextSwitchCount` 并把切入 KSE 放进 `switchedIn`，由 01 `Kernel` 统一给切入者加 **+3 tick `kernelDebtTicks`** 与全局 `kernelDebtTicksTotal += 3` |
| **第二级（用户级/载体级）** | `UltDispatcher`（`ult_dispatch.ts`） | 用户级控制块 `UCB`（ULT、LWP 上的 UCB、Fiber） | 仅在宿主 KSE 获得第一级预算时运行；`ULT` 按 **5 tick** 子时间片轮转，`LWP` 静态 M:N 绑定，`Fiber` 纯主动 `YIELD` 协作切换 | 只累加 `ultSwitchCount`，**绝不增加 `contextSwitchCount`、不产生 +3 内核切换债** |

### 1.2 五种执行模型对比（02 的调度与状态语义）

| 模型 | 承载结构 | 内核栈 | 用户栈 | 时间片与切换 | 内核阻塞连带行为 |
| --- | --- | --- | --- | --- | --- |
| **KTHREAD** | 1 进程（或内核守护壳）配 1 KSE，无 UCB | 4 片（16KB） | **0**（`userStackBlockId=0`） | 第一级直接调度（含 `kflushd`/`kreclaimd` 后台守护，KSE 级量子轮转/守护周期执行） | 只阻塞自身 KSE，不影响其他进程/线程 |
| **KLT** | 1:1，每 KLT 对应 1 KSE | 4 片 | **2 片** | 第一级 `quantumTicks`（默认 20）时间片轮转/抢占 | **不连带**：单个 KLT 阻塞 IO/锁时，同进程其他 KLT 继续推进 |
| **ULT（M:1）** | 多 UCB 静态绑定到同一宿主 KSE | 共享宿主 **4 片** | 每 UCB **2 片** | 宿主获第一级预算后，`UltDispatcher` 按 **5 tick 子时间片**轮转；`YIELD` 立即切下一个就绪 UCB | 非睡眠内核阻塞调用 `blockCarrier` **连带挂起宿主 KSE**；宿主内其他 READY UCB 被动停滞（`carrierBlockCascade`）；用户态 `SLEEP` 不连带宿主（由内核全睡规则处理） |
| **LWP（静态 M:N）** | N 个 LWP 载体 KSE，UCB 静态绑定 `boundKseId`（**终身不迁移载体**） | 每 LWP **4 片** | 每 UCB **2 片** | 一级在 N 个 LWP 间调度，二级在各 LWP 自己的 UCB 间按 5 tick 轮转 | **部分连带**：某 LWP 阻塞只连带绑定它的那组 UCB，其余 `N-1` 个 LWP 上的 UCB 照常运行（N=4 相比 N=2 的 `carrierBlockCascadeTicks` 更小） |
| **Fiber（协程）** | 多 Fiber UCB 绑定同一载体 KSE | 共享载体 4 片 | **0 片**（不占独立物理栈块） | **永不定时抢占**：不受 5 tick 子时间片限制，只有主动 `YIELD`、阻塞或终止才切换 | 非阻塞网络/IO 常配 `nonBlock=true`（EAGAIN 自动让出）使用；协程切换只计 `ultSwitchCount` |

T1 全形态夹具栈物理片数实测（16 个逻辑工作单元）：总栈片 **KLT 96（64 内核 + 32 用户）/ ULT 36（4+32）/ LWP N=4 48（16+32）/ Fiber 4（4+0）**，直观体现“ULT 省物理片但付出连带阻塞代价、Fiber 几乎零栈底噪”的取舍。

### 1.3 五态状态机与阻塞时间哨兵约定

- 任务五态（`TaskState`）：`NEW`（新建）、`READY`（就绪，未上核 `cpuId=-1`）、`RUNNING`（在核运行，记录 `cpuId`）、`BLOCKED`（阻塞，记 `blockReason`）、`TERMINATED`（终止）。
- **`blockUntilTick` 哨兵铁律**：
  - `blockUntilTick = -1`：**非定时阻塞**（`MUTEX_WAIT`、`SEM_WAIT`、`QUEUE_WAIT`、非定时 IO/网络阻塞、`DISK_IO` 等），**只能由对应同步/中断事件唤醒**，`wakeExpired` 定时扫描绝不唤醒它；
  - `blockUntilTick > 0` 且 `blockReason === 'SLEEP'`：定时睡眠，`wakeExpired` 在当前 tick 到达 `blockUntilTick` 时将其唤醒回 `READY`。
- **退出与终止幂等**：所有 `terminate*`、`exit()` 清理函数均可重复调用而不重复计数、不重复释放；`pcb.exitTick` 首次写入后不被后续刷新覆盖。

---

## 二、五个核心模块的完整功能与接口说明

### 1. `process.ts` —— PCB 表与进程五态派生（`ProcessTable`）

#### 功能职责

- 管理 `Map<number, PCB>`，维护 PID 合法性、唯一性、创建参数与页表句柄共享引用不变量。
- **K/M 页表一致引用约定**：创建 PCB 时不深拷贝页表，而是让 `PCB.pageTable === mapping.pageTable`、`PCB.pfnToVpn === mapping.pfnToVpn`、`PCB.vpnBitmap === mapping.vpnBitmap` 指向同一实例，保证内存模块与内核看到的是同一份映射。
- 按方案 §3.3 规则聚合子执行流（KSE + UCB）状态，派生进程整体五态与 `exitTick`。

#### 导出接口与方法一览

| 接口 / 方法 | 签名 | 功能与边界规则 |
| --- | --- | --- |
| `ProcessCreateOptions` | `interface { pid, programName, ppid?, priority?, role?, isKernelProcess?, threadLibKind?, workloadHintForScenario? }` | 建 PCB 参数包；`ppid` 默认 0、`priority` 默认 5、`role` 默认 `'APP'`、`workloadHintForScenario` 默认 `'CPU_HEAVY'` |
| `create` | `(options: ProcessCreateOptions, mapping: ProcessPageTableHandle) => PCB` | 校验 `pid` 为安全正整数且 `< 100,000,000`（防止与内部逻辑序号编码冲突）、禁止重复 `pid`（重复抛错）；建初态为 **`NEW`** 的 PCB，独立初始化 `fdTable`、`privateBlocks`、`mutexHeld`、统计字段（`cpuTimeUsedTicks=0`、`exitTick=null`、`diskIoBlockTotalTicks=0`、`netBlockTotalTicks=0`、`deadlineMissCount=0`），并登记入表 |
| `allocatePid` | `() => number` | 从 `1000` 起单调递增分配 PID，线性探测跳过已占用编号；**单调不回退、不复用已退进程 PID**，避免旧资源串用 |
| `get` / `remove` | `(pid: number) => PCB \| undefined` / `(pid: number) => void` | 按 PID 查询 / 从表中删除 PCB 记录（物理内存与栈片回收由内核调用 03 接口完成） |
| `all` | `() => PCB[]` | 返回**按 PID 升序排序的新数组**，保证遍历确定且外部排序不会污染内部 `Map` |
| `deriveState` | `(pid: number, childStates: readonly TaskState[], tick: number) => TaskState` | **按固定优先级派生进程五态**：`RUNNING > READY > NEW > BLOCKED > TERMINATED`。<br>① 有任一 `RUNNING` → `RUNNING`；② 否则有 `READY` → `READY`；③ 否则有 `NEW` → `NEW`；④ 否则有 `BLOCKED` → `BLOCKED`；⑤ 仅当**非空列表全为 `TERMINATED`** → `TERMINATED`。<br>**空列表保护**：若 `childStates` 为空数组（例如内核聚合时过滤掉 `worldDriven` 世界通道代表 KSE 后无普通子流），**保持当前 `pcb.state` 不变且不写 `exitTick`**，绝不误判进程已退出。<br>首次派生为 `TERMINATED` 时执行 `pcb.exitTick ??= tick`（幂等，重复刷新不覆盖首次退出时刻）。<br>对不存在的 PID 抛错（内部 `require` 检查）。 |

---

### 2. `threads.ts` —— KSE / UCB 实体表与执行上下文初始化（`newContext`、`ThreadTable`）

#### 功能职责

- 分表维护 `Map<number, KSE>`（一级内核调度对象）与 `Map<number, UCB>`（二级用户级线程/协程对象）。
- `kseId` 与 `utid` 均从 `1` 起**单调递增且不复用**，使 `0` 能安全作为“未分配栈块 ID”的哨兵值。
- 同步维护双向索引：创建 KSE 时同时写入全局 `kses` 表与 `pcb.kseIds` 数组。
- 为每条执行流生成独立的 `ExecContext`（程序计数器 `pc`、函数名、局部变量、调用帧、阻塞挂起操作 `pendingOp`、站点调用次数表 `siteCallCounts` 与独立随机种子状态）。

#### `newContext`（导出工具函数）

签名：`newContext(seed: number, arrivalSeq: number, spawnOrdinal: number, defaultFunc = 'main'): ExecContext`

- **逻辑任务序号无碰撞编码**：`logicalTaskOrdinal = arrivalSeq * 1048576 + spawnOrdinal`（`1048576 = 2^20` 为每个到达批次预留 `spawnOrdinal` 位宽，不同 `(arrivalSeq, spawnOrdinal)` 组合绝不碰撞；脚本执行流序号非负，与世界层负序号 `-1, -2, ...` 数域严格隔离）。
- **独立确定性随机种子**：`rngState = mixLogicalSeed(seed, arrivalSeq, spawnOrdinal)`（调用 01 的 `prng.ts` FNV/`Math.imul` 整数雪崩混合），不使用动态 `kseId`/`utid`，也不让同批线程共享随机序列——保证执行结果不随调度交错顺序漂移。
- 初始状态：`pc=0`、`currentFunc=defaultFunc`、`callFrames=[]`、私有 `localVars` 与 `siteCallCounts` Map、`pendingOp=null`、`nextOpSeq=0`、`lastSyscallResult=0`。

#### `ThreadTable` 方法与字段

| 方法 | 签名 | 功能与规则 |
| --- | --- | --- |
| `createKse` | `(pcb: PCB, model: KSE['model'], seed: number, arrivalSeq = 0, spawnOrdinal = 0, scriptFunc = 'main', userStackBlockId = 0, kernelStackBlockId = 0) => KSE` | 分配新 `kseId`（自增 1）；初态 **`READY`**、`cpuId=-1`、`priority=pcb.priority`、`blockReason=null`、`blockUntilTick=-1`、`waitingMutexId=null`、`remainingQuantumTicks=0`（首次被调度选中时由调度器补满 `quantumTicks`）、`kernelDebtTicks=0`（栈/创建债由内核按模型注入）；创建私有 `heldMutexIds` Set 与独立 `execContext`；写入 `kses` 并同步 `pcb.kseIds.push(kseId)`。栈块 ID 写入入参字段，物理分配/回填由内核与 03 协作完成 |
| `createUcb` | `(pid: number, boundKseId: number, model: 'ULT' \| 'FIBER', seed: number, arrivalSeq = 0, spawnOrdinal = 0, scriptFunc = 'main', userStackBlockId = 0, priority = 5) => UCB` | 分配新 `utid`；初态 **`READY`**、静态绑定 `boundKseId`（**创建后终身不变**）、`blockUntilTick=-1`、`carrierBlockedCascade=false`（该标记用于区分“自身就绪但因宿主内核阻塞而被动停滞”与正常就绪）、独立 `heldMutexIds` 与 `execContext` |
| `getKse` / `getUcb` | `(kseId: number) => KSE \| undefined` / `(utid: number) => UCB \| undefined` | 按 ID 查实体（O(1)） |
| `byPid` / `ucbsByPid` | `(pid: number) => KSE[]` / `(pid: number) => UCB[]` | 按 `pid` 过滤并返回**按 ID 升序**的新数组，保证状态聚合、债务/锁汇总与退出清理顺序不依赖 Map 插入顺序 |
| `ucbsByCarrier` | `(kseId: number, includeTerminated = false) => UCB[]` | 查询静态绑定在某载体上的 UCB（按 `utid` 升序）；**默认排除 `TERMINATED`**（已退出流不参与载体轮转与连带统计），传 `true` 供审计使用 |
| `allKses` / `allUcbs` | `() => KSE[]` / `() => UCB[]` | 返回全部 KSE / UCB 的升序新数组（调度器每轮传入的 `kses` 来源即 `allKses()`） |
| `liveUcbCount` | `() => number` | 只统计 `state !== 'TERMINATED'` 的活跃 UCB 数量 |
| `terminateKse` | `(kseId: number) => void` | **幂等终止**（不存在则直接返回）：置 `state='TERMINATED'`、`cpuId=-1`、`blockReason=null`、`blockUntilTick=-1`、`waitingMutexId=null`、`remainingQuantumTicks=0`，杜绝残留定时唤醒或核占用；保留对象与 `pcb.kseIds` 索引供快照审计。栈释放与锁孤儿化由内核在调用前后统一执行 |
| `terminateUcb` | `(utid: number) => void` | **幂等终止** UCB：置 `TERMINATED`、清阻塞字段与 `carrierBlockedCascade` 标记；不再被 `UltDispatcher` 选中（`next` 过滤非终止 UCB） |

---

### 3. `scheduler.ts` —— 第一级多核 KSE 调度器（`Scheduler`）

#### 功能职责

- 实现**且仅实现** `RR`（时间片轮转）与 `PRIORITY`（数值小者优先 + 优先级抢占，同优先级 FIFO/RR），**不含 MLFQ**。
- 维护每核当前占用表 `cpuCurrent`、每核最近占用者 `lastKseOnCpu`、yield 免切换豁免集合 `yieldNoSwitchCpu`，以及就绪队列结构（RR 单队列 `rrQueue`、PRIORITY 优先级桶 `prioQueues`、入队去重集合 `queuedSet`）。
- **核心不变量**：同一 KSE 至多出现在一个就绪位置或核槽位之一（`queuedSet` 去重 + `cpuCurrent.includes` 门禁保证**在核集合与就绪集合互斥**）。

#### 公开字段与属性

| 字段 | 含义 |
| --- | --- |
| `cpuCount` | 当前逻辑核数（构造与修改时向下取整并钳制 `>= 1`） |
| `quantumTicks` | 第一级时间片长度（默认 20，向下取整钳制 `>= 1`） |
| `algorithm` | `'RR' \| 'PRIORITY'`，可用 `setAlgorithm` 热切换 |
| `contextSwitchCount` | **只累计第一级 KSE 真实上下文切换次数**（不含 ULT/Fiber 二级切换），由调度器内部单点维护 |

#### 方法与调度规则详解

| 方法 | 签名 | 功能与实现规则 |
| --- | --- | --- |
| `constructor` | `(cpuCount = 4, quantumTicks = 20, algorithm = 'RR')` | 初始化核槽位数组 `cpuCurrent` 与 `lastKseOnCpu`，核数与时间片均取整且至少为 1（防 0 核永不调度、0 时间片死循环） |
| `setAlgorithm` | `(algorithm: SchedulerAlgorithm) => void` | 热切换 RR/PRIORITY：清空旧就绪索引（`rrQueue`/`prioQueues`/`queuedSet`），不改动任何 KSE 的 `state`；下一轮 `scheduleDetailed` 自动把全部存活 READY KSE 按新算法重建队列，杜绝旧算法残留顺序 |
| `setCpuCount` | `(count: number) => void` | 扩容补空核槽位；**缩容时清空被裁核上的当前/历史占用记录和 `yieldNoSwitchCpu` 免切换标记**。被裁核上原本处于 `RUNNING` 的 KSE 由下一次 `scheduleDetailed` 入口的“失配回收”段统一摘核转 `READY` 回就绪队列（**修复了缩容后 KSE 卡在不存在核上成为永久孤儿 RUNNING 的问题**） |
| `enqueue` | `(kse: KSE) => void` | 入队门禁：仅当 `state === 'READY'`、`!worldDriven`、未在 `queuedSet`、未绑定在任何 `cpuCurrent` 槽位时入队；RR 进 `rrQueue` 尾部，PRIORITY 进 `prioQueues.get(priority)` 桶尾部 |
| `requeueTail` | `(kse: KSE) => void` | 时间片耗尽或让出后的重排：先从 `cpuCurrent` 摘除；若已 `TERMINATED`、`BLOCKED` 或 `worldDriven` 只复位 `cpuId=-1` 不回队列；否则置 `READY`、`cpuId=-1` 并去重入队尾。**此处不增加 `contextSwitchCount`**（重排不等于真实换人，切换推迟到选人落座时判定） |
| `noteYield` | `(kse: KSE) => void` | 用户主动 `YIELD`（KSE 级）：把 `kse.cpuId` 记入 `yieldNoSwitchCpu` 豁免集合，并将 `remainingQuantumTicks` 清零，使其在下一次调度入口被重排后，紧接着切到下一个 KSE 时**不计 `contextSwitchCount`、不加 +3 切换债**。注：若该核随后发生的是 **PRIORITY 高优抢占**，抢占分支会显式删除该豁免标记，保证抢占仍正常记账 |
| `removeFromCpu` | `(kseId: number) => void` | 阻塞/挂起/退出时使用：同时清除核槽位占用与就绪队列项（同步 `queuedSet`），**刻意不修改 `kse.state`**（五态迁移由调用方掌控） |
| `blockOrRemove` | `(kse: KSE) => void` | 调用 `removeFromCpu` 并将 `kse.cpuId = -1` |
| `wake` | `(kse: KSE) => void` | 唤醒 KSE：`TERMINATED` 或 `worldDriven` 直接忽略；否则从核槽位摘除、置 `READY`、清 `blockReason` 与 `blockUntilTick=-1`、`cpuId=-1` 并入就绪队尾 |
| `wakeExpired` | `(kses: readonly KSE[], tick: number) => void` | **定时唤醒扫描**：只针对 `state === 'BLOCKED'`、`blockReason === 'SLEEP'`、`blockUntilTick > 0` 且 `blockUntilTick <= tick` 的非世界直驱 KSE 执行 `wake`；`blockUntilTick <= 0`（尤其是 `-1` 非定时阻塞）一律跳过 |
| `tick` | `(kses: readonly KSE[]) => void` | 外部兼容推进接口：**不重复扣减时间片预算**（预算由内核主执行循环按实际运行扣），只把 `state === 'RUNNING' && remainingQuantumTicks <= 0` 的 KSE 重排到队尾 |
| `schedule` | `(kses: readonly KSE[]) => KSE[]` | `scheduleDetailed(kses).selected` 的简版封装：返回本 tick 各核 RUNNING KSE（按 `cpuId` 升序，最多 `cpuCount` 个） |
| `scheduleDetailed` | `(kses: readonly KSE[]) => { selected: KSE[]; switchedIn: KSE[] }` | **核心调度入口（每 tick 由内核调用）**，按下面 6 个确定步骤执行 |

##### `scheduleDetailed` 的 6 步确定性流程

1. **脏状态清理**：对列表中 `TERMINATED` / `BLOCKED` / `worldDriven` 的 KSE 强制 `blockOrRemove`（摘核槽并清出就绪队列）；释放 `cpuCurrent` 上已非 `RUNNING` 或转为 `worldDriven` 的失效槽位并复位其 `cpuId`。
2. **失配回收**：扫描所有 `RUNNING` 且非 `worldDriven` 的 KSE，若其 `cpuId` 越界（`<0` 或 `>= cpuCount`）或对应 `cpuCurrent[cpuId]` 不等于自身 `kseId`（典型如刚经历 `setCpuCount` 缩容），执行 `requeueTail` 转为 `READY` 回队重排。随后把外部直接置为 `READY` 但未登记的 KSE 兜底 `enqueue`。
3. **PRIORITY 限量精准抢占**（仅 `algorithm === 'PRIORITY'` 时）：
   - 先统计当前空闲 CPU 槽位数 `freeSlots`；高优就绪候选优先消耗空槽，**有空槽时绝不抢占**。
   - 把就绪候选按实际出队顺序（优先级数值升序、桶内 FIFO）排列；把运行中 KSE 作为候选牺牲者按**最低优先级优先（数值从大到小）、同优先级核号升序**排序。
   - 空槽用完后做一对一配对：只有 `candidate.priority < victim.priority`（严格更高优先级）才抢占该牺牲者槽位，立即 `requeueTail` 牺牲者并删除该核的 `yield` 免切换豁免标记（保证抢占必须计真实切换）。
   - 两个序列都按单调方向排序，一旦某候选压不过当前剩余最低优先级牺牲者即 `break` 结束本轮抢占。
   - 效果：**4 核满载只来 1 个高优任务时只切 1 次（不会把 4 个低优核全部洗牌）**，且优先让最低优先级的核让位（对应 `scheduler.ts` 中 `orderedReadyList` 与双指针配对实现）。
4. **逐核填空与时间片管理**：按 `cpuId` 从 `0` 到 `cpuCount-1` 遍历，已有合法 `RUNNING` 占用者的槽位保持不动（跨 tick 连续执行）；空槽从 `popNext` 弹下一个有效 `READY` KSE（最多两轮兜底补登 `READY`）。若返回 `null` 说明系统无就绪任务，剩余空核闲置。
5. **真实切换三要素判定**：同时满足 ① 该核此前有占用者（`prevOnCpu !== null`）、② 前后 `kseId` 不同、③ 未被 `yieldNoSwitchCpu` 豁免命中，才算一次 `realSwitch`——累加 `contextSwitchCount`、将切入者放入 `switchedIn`（内核据此对 `switchedIn` 加 +3 `kernelDebtTicks`）、并把 `remainingQuantumTicks` 补满为 `quantumTicks`；未发生真实切换的续跑保留原剩余预算（`remainingQuantumTicks <= 0` 时也补满）。
6. **落座与稳定返回**：置选中 KSE `state='RUNNING'`、`cpuId=c`，更新 `cpuCurrent[c]` 与 `lastKseOnCpu[c]`；最后按 `cpuId` 升序收集返回 `selected`（按 `cpuId` 再 `kseId` 排序保证严格确定），连同 `switchedIn` 返回。

---

### 4. `ult_dispatch.ts` —— 第二级 UCB 载体调度器（`UltDispatcher`）

#### 导出常量与计数

- `ULT_SUB_QUANTUM_TICKS = 5`：ULT 用户级子时间片固定为 **5 tick**（在宿主 KSE 的内核时间片内轮转，不触发内核级切换）。
- `ultSwitchCount`：只统计**二级 UCB 切换次数**（首次从空到选中某 UCB 计一次；`utid` 真正改变才累加并把 `subUsed` 归零，同一 UCB 续跑不计）。

#### 内部机制

- 为每个载体 `kseId` 独立惰性维护 `CarrierUltState { lastUtid, subUsed }`（上次执行的 UCB 编号、当前 UCB 已用子时间片数），并维护 `yieldedUtids` 集合暂存主动让出的 UCB（防止“子时间片未用完”规则把它继续选回）。
- 只考察传入列表中 `boundKseId === carrier.kseId` 且 `state !== 'TERMINATED'` 的 UCB——**绝不跨载体借用或迁移 UCB**。

#### 方法一览

| 方法 | 签名 | 功能与规则 |
| --- | --- | --- |
| `next` | `(carrier: KSE, ucbs: readonly UCB[]) => UCB \| undefined` | 选择本 tick 在该宿主上执行的 UCB（**只选人，不推进 `pc`**），选择优先级如下：<br>① **内核阻塞恢复优先（铁律）**：若 `carrier.blockedOnBehalfOfUtid !== null`，在绑定 UCB 中找到目标：目标已回 `READY` 则直接锁定并返回它（防止其他 UCB 插队）；若目标已退出（不在非终止绑定列表中），清除宿主残留的 `blockedOnBehalfOfUtid` 标记避免永久卡死，随后走常规轮转。<br>② 常规候选池为同载体全部 `READY` UCB；为空返回 `undefined`（由内核决定宿主是否随全睡规则睡眠）。<br>③ **Fiber 永不定时抢占**：若当前 `lastUtid` 仍在就绪池、未 yield 且模型为 `FIBER`，无条件续跑该 Fiber。<br>④ **ULT 5 tick 子时间片**：若当前 UCB 未 yield 且 `subUsed < 5`，继续运行当前 UCB。<br>⑤ **确定性循环轮转**：按 `utid` 升序排序，优先选严格大于 `lastUtid` 的第一个就绪 UCB，到末尾则回绕取 `ready[0]`。 |
| `noteBudgetConsumed` | `(carrier: KSE, ticks: number) => void` | 记录宿主本 tick 实际消耗的预算，累加到该载体当前 `subUsed`（供下次判断是否达到 5 tick 子时间片） |
| `yieldUcb` | `(carrier: KSE, ucb: UCB) => void` | 用户态主动 `YIELD`：把 `ucb.utid` 加入 `yieldedUtids` 并把对应载体 `subUsed` 拉满到 5（双保险），保证下一次 `next()` 立即切到同载体下一个就绪 UCB/Fiber |
| `resetCarrier` | `(kseId: number) => void` | 载体 KSE 退出时清除其 `states` 游标记录，释放内存并避免残留旧 `subUsed` |
| `blockCarrier` | `(carrier: KSE, ucb: UCB, reason: UCB['blockReason']) => void` | **连带阻塞入口**（由 01 内核 `blockExecution` 在 UCB 触发 `LOCK`/`SEM_WAIT`/`IO_READ`/`SOCK`/`POP_Q` 等非定时内核阻塞时调用）：<br>① `ucb` 置 `BLOCKED`、记 `blockReason`、`blockUntilTick=-1`；<br>② **宿主 KSE 一并挂起**：置 `BLOCKED`、相同 `blockReason`、`blockUntilTick=-1`、`cpuId=-1`（内核随后调 `scheduler.removeFromCpu` 摘出调度器）；<br>③ 记录 `carrier.blockedOnBehalfOfUtid = ucb.utid` 标识代理阻塞目标。同载体其它 READY UCB 因宿主下核而被动停滞，形成 ULT M:1 的连带阻塞现象 |
| `wakeCarrier` | `(carrier: KSE, ucb: UCB) => void` | **事件/中断唤醒**：`ucb` 置 `READY` 并清阻塞原因、`blockUntilTick` 与 `carrierBlockedCascade`；若宿主未终止则置 `READY`、清阻塞字段、`cpuId=-1`，**故意保留 `blockedOnBehalfOfUtid`**，直到该 UCB 在宿主预算内真正执行完恢复收尾（由 `syscall.ts`/`kernel.ts` 收尾末尾清零）才交还普通轮转 |

> 用户级 `SLEEP` 的处理边界：UCB 的用户态 `SLEEP` 不调用 `blockCarrier`（不连带挂起宿主），由内核睡眠回调维护 UCB 自身的 `blockUntilTick` 并在同宿主全部 UCB 均不可运行时按全睡规则处理宿主；`blockCarrier` 专用于内核阻塞型系统调用。

---

### 5. `sync_ipc.ts` —— 同步原语与 IPC 等待队列（`SyncIpc`）

#### 命名空间与键规则

- **锁与信号量键严格为 `${pid}:${name}`**（静态方法 `SyncIpc.mutexKey(pid, name)`）：**进程内命名空间隔离**，进程 A 的 `'m'` 与进程 B 的 `'m'` 是完全不同的两把锁，互不影响。
- 等待队列里存的是统一执行标签 **`execTag`**：纯 KSE 为 `${pid}:${kseId}`，UCB 为 `${pid}:u${utid}`（由 01 内核与 04 `syscall.ts` 按此格式构造并解析）。所有等待队列均为 **FIFO 且按 `tag` 去重**（同一执行流在等待期间不会重复占据多个位置）。

#### 公开字段与诊断计数

| 字段 | 类型/初值 | 含义 |
| --- | --- | --- |
| `mutexes` | `Map<string, MutexRecord>` | 互斥锁表，记录 `{ mutexId, ownerTag, state: 'FREE' \| 'HELD' \| 'ORPHANED', waitQueue }` |
| `semaphores` | `Map<string, SemaphoreRecord>` | 计数信号量表 `{ count: number, waitQueue: string[] }`（`SemaphoreRecord` 为本文件导出的接口） |
| `queueWaiters` | `Map<string, string[]>` | 按队列名 `queueName` 维护 `POP_Q` 空队列等待者 FIFO 列表 |
| `invalidLockOpCount` | `number`（0） | 非持有者或孤儿锁 `UNLOCK` 被拒的累计次数（`sync_ipc` 返回 `null`，由 04 `syscall.ts` 负责对该计数 `+1`） |
| `abnormalLockExitCount` | `number`（0） | KSE 或 UCB **持锁退出产生孤儿锁**的累计次数（由 `exit()` 内部直接累加） |

#### 方法一览

| 方法 | 签名 | 功能与规则 |
| --- | --- | --- |
| `mutexKey` | `static (pid: number, name: string) => string` | 生成规范锁/信号量键 `` `${pid}:${name}` `` |
| `lock` | `(pid: number, name: string, tag: string) => boolean` | 非阻塞抢锁：懒初始化锁记录为 `FREE`；仅当 `state === 'FREE' && ownerTag === null` 时置 `ownerTag=tag`、`state='HELD'` 并返回 `true`；否则（含 **`ORPHANED` 孤儿锁**）将 `tag` 去重加入 `waitQueue` 尾部并返回 `false`（由调用方挂起 `MUTEX_WAIT`）。`ORPHANED` 锁刻意不再可获取，以暴露持锁退出缺陷 |
| `unlock` | `(pid: number, name: string, tag: string) => { next: string \| null; mutexId: string } \| null` | 释放并**直接移交锁所有权**：若锁不存在、`ownerTag !== tag` 或状态为 `ORPHANED`，返回 `null` 且绝不改锁状态（调用方计非法解锁并返回 `-1`）。合法解锁时若 `waitQueue` 非空，`shift()` 出队首 `w`，**立即**令 `ownerTag=w`、`state` 保持 `HELD`（杜绝释放后唤醒窗口期被第三者插队），返回 `{ next: w, mutexId }`；队列空时才清 `ownerTag=null`、`state='FREE'` 并返回 `next: null`。调用方随后执行 `grantLockToTag` 登记新持有者 `heldMutexIds` 并唤醒 `w`（**唤醒后直接交付结果，被唤醒者绝不重抢锁**） |
| `semInit` | `(pid: number, name: string, initialCount: number) => void` | 幂等初始化信号量：已存在则保留原 `count` 与 `waitQueue`，不覆盖正在使用的计数 |
| `semWait` | `(pid: number, name: string, tag: string) => boolean` | `SEM_WAIT`：未初始化默认 `count=0`；`count > 0` 时立即 `count -= 1` 返回 `true`（成功无需阻塞）；否则**不扣 `count`**，把 `tag` 去重入队尾返回 `false`（调用方挂起 `SEM_WAIT`，`blockReason === 'SEM_WAIT'`） |
| `semPost` | `(pid: number, name: string) => string \| null` | `SEM_POST` 许可直接移交：若 `waitQueue` 非空，`shift()` 出队首 `next` 并返回该 `tag`，**`count` 不变**（许可直接交给等待者，唤醒收尾不重复减 `count`）；无等待者时 `count += 1` 并返回 `null` |
| `getMutex` / `allMutexes` | `(mutexId: string) => MutexRecord \| undefined` / `() => MutexRecord[]` | 按复合键查询单把锁 / 返回全部锁记录（供孤儿锁与 UI 状态查询） |
| `waitForQueue` | `(name: string, tag: string) => void` | `POP_Q` 发现队列为空时把执行标签 `tag` 去重追加到 `queueWaiters` 中 `name` 的等待列表 |
| `dequeueQueueWaiter` | `(name: string) => string \| undefined` | `PUSH_Q` 成功投递后按 FIFO 弹出队首等待者标签并返回（若列表清空则删除 Map 键防常驻累积）；无等待者返回 `undefined`。注意只负责队列等待名单，块的实际弹出在接收者恢复收尾时现场执行 |
| `exit` | `(tag: string, heldMutexIds: Set<string>) => number` | **执行流（KSE 或 UCB）退出同步清扫（核心防死锁机制）**：<br>① 遍历传入 `heldMutexIds`：仅处理 `record.ownerTag === tag` 的锁，置 **`state='ORPHANED'`、`ownerTag=null`、保留原 `waitQueue` 不动（不唤醒原锁等待者）**，每把累加局部 `orphaned`；<br>② 清空入参 `heldMutexIds` 并令 `this.abnormalLockExitCount += orphaned`；<br>③ **从所有互斥锁 `waitQueue`、所有信号量 `waitQueue` 以及所有 `queueWaiters` 列表中剔除本 `tag`**，并清理空的 `queueWaiters` 键。<br>**关键作用**：只清理“尚未拿到锁的排队标签”，不清理已转 `ORPHANED` 的原持锁表项；避免退出者残留在等待队列队首，导致后续其他线程 `unlock` 把锁所有权移交给一个已经退出的“死标签”（`ownerTag` 变成死流标签、永久 HELD、其他等待者全部死锁）。返回本次新产生的孤儿锁数量 |
| `releaseProcessSync` | `(pid: number) => void` | **进程整体退出清理**：仅删除 `${pid}:` 前缀的互斥锁与信号量表项，**绝不触碰其它进程同名前缀资源**（遍历前先拷贝键数组保证删除安全）。队列 `queueWaiters` 为全局命名队列，各成员标签已由逐个 `exit()` 清理 |
| `clear` | `() => void` | 场景重载/重置时清空全部锁、信号量、队列等待表，并把 `invalidLockOpCount`、`abnormalLockExitCount` 归零，保证跨场景完全隔离 |

---

## 三、02 与内核主循环及其它工作包的协作链路

### 3.1 每个 tick 内核如何使用 02 模块（调用顺序概览）

1. **定时/事件唤醒阶段**（01 `kernel.ts` 驱动）：
   - 定时到期：内核调用 `scheduler.wakeExpired(kses, tick)` 唤醒到期的 `SLEEP` KSE，UCB 睡眠则由内核按到期 tick 唤醒对应 UCB。
   - 事件到达（`UNLOCK`、`SEM_POST`、IRQ1/磁盘完成、网络包到达、`PUSH_Q`、守护周期建议）：内核或 04 `syscall.ts` 先调 `sync_ipc` 对应接口获取 `next` 标签，再走内核统一 `wakeByTag(tag, expectedSyscall, result)`（严格校验目标 `pendingOp.syscallName === expected` 才写入 `pendingResult` 并唤醒，防误唤醒），并把对应 KSE 交回 `scheduler` 可调度状态。若被唤醒的是 `kreclaimd` 且有整理建议，内核直接 `scheduler.wake(daemon)`。
2. **第一级调度选人**（`scheduleAndRun` 阶段）：
   - 内核调用 `scheduler.scheduleDetailed(allKses)` 得到 `{ selected, switchedIn }`；对 `switchedIn` 中每个切入 KSE 执行 `kernelDebtTicks += 3` 与全局 `kernelGlobalDebtTotal += 3`。
3. **逐核执行与还债扣减**：
   - 选中 KSE 若 `kernelDebtTicks > 0`：内核按 1:1 扣减 `kernelDebtTicks -= 1` 与 `remainingQuantumTicks -= 1`（记 CPU 时间、不推进用户 `pc`），债务期间时间片耗尽则 `scheduler.requeueTail`。
   - 若选中的是后台守护（`kflushd`/`kreclaimd`）：内核执行 `runDaemonTick`（刷脏页 `FLUSH_PAGE` 睡 100 tick / 按策略建议 `memory.compact` 整理 `SCAN_RECLAIM` 睡 50 tick），随后 `putDaemonBackToSleep` 调 `scheduler.removeFromCpu` 立即摘核并设 `SLEEP` 到期唤醒 tick。
   - 若 KSE 是载体（`ultDispatcherPid !== null`）：内核调用 `UltDispatcher.next(carrier, ucbs)` 选 UCB 执行，按消耗预算调 `noteBudgetConsumed`；全部非终止 UCB 均不可运行且全睡时宿主随全睡规则睡眠。否则执行 KSE 自身脚本上下文。
4. **系统调用中的同步与阻塞联动**（04 `syscall.ts` 调 02 接口 + 01 回调）：
   - `LOCK`：调 `sync.lock(pid, name, tag)`。成功则 `heldMutexIds.add(mutexId)`；失败则把现场封存进 `ctx.pendingOp`（`syscallName='LOCK'`、`pc` 不动、`resumePc=pc+1`），调内核阻塞回调：纯 KSE 置 `MUTEX_WAIT` 并 `scheduler.removeFromCpu`；UCB 则调 `UltDispatcher.blockCarrier` 连带挂起宿主。
   - `UNLOCK`：调 `sync.unlock(...)`。返回 `next` 非空时，内核 `grantLockToTag` 把锁键加入新持有者 `heldMutexIds`，再 `wakeByTag(next, 'LOCK', 0)` 唤醒（对 UCB 走 `wakeCarrier` 保留代理标记）。`next` 被唤醒上 CPU 后，`resumeBlockedCall` 收尾写 `lastSyscallResult`、跳 `pc = resumePc`、清 `pendingOp`，**最后才清 `carrier.blockedOnBehalfOfUtid`**，防止其他 UCB 在收尾前插队。
   - `SEM_WAIT`/`SEM_POST`、`PUSH_Q`/`POP_Q`：与上面同构——移交许可/唤醒只写 `pendingResult`（`POP_Q` 唤醒时 `pendingResult` 保持 `null`，**块在恢复收尾时才现场弹出一次并写 `saveAs`**；若收尾前被其它消费者抢空，则保留原 `pendingOp` 与 `pc` 重新挂回 `QUEUE_WAIT` 阻塞，不推进假成功）。
5. **退出与状态派生收尾**：
   - 单个 KSE/UCB 退出：内核先调 `sync.exit(tag, heldMutexIds)` 处理孤儿锁并清除其排队标签，再释放栈片与内存块（03），调 `scheduler.blockOrRemove(kse)` + `threads.terminateKse(...)`（或 `threads.terminateUcb`）；若宿主 `blockedOnBehalfOfUtid` 指向已死 UCB，内核清掉代理标记并把仍阻塞的宿主恢复为 `READY`。
   - 整进程退出（`terminateProcess`）：终止全部存活 KSE（连带其 UCB）与残余 UCB，调 `sync.releaseProcessSync(pid)` 删除 `${pid}:` 前缀锁/信号量，清除进程栈重试队列，写 `pcb.exitTick` 并派生为 `TERMINATED`。
   - 每 tick 末（`finishTickBookkeeping`）：内核收集该进程普通 KSE/UCB 子状态传给 `processes.deriveState(pid, states, tick)` 刷新 PCB 五态。

### 3.2 纯 KSE 的 `YIELD` 与免切换计数闭环

- 纯 KSE 执行 `YIELD` 时，内核调用 `scheduler.noteYield(kse)`（记录当前核到 `yieldNoSwitchCpu`、时间片清零），本 tick 收尾将该 KSE `scheduler.requeueTail(kse)`。
- 紧接着 `scheduleDetailed` 给空出的核选入下一个 KSE 时，`realSwitch` 因命中 `yieldNoSwitchCpu` 豁免而为 `false`：`contextSwitchCount` 不变、`switchedIn` 不含新切入者、内核不加 +3 切换债。若该核随后不是普通换人而是被 PRIORITY 抢占分支处理，豁免标记会被删除，保证抢占切换债不被吞掉。

---

## 四、调度与同步相关指标口径（02 产出 vs 内核聚合）

`MetricsSnapshot` 由 01 `kernel.ts` 汇总对外输出，其中与 02 直接相关的指标来源如下：

| 指标 | 数据来源与统计口径 | 02 模块贡献 |
| --- | --- | --- |
| `contextSwitchCount` | 第一级 KSE **真实上下文切换次数**（切换三要素 + yield 豁免 + 抢占豁免删除规则），不含二级 UCB 切换 | **`Scheduler.contextSwitchCount` 直接维护** |
| `ultSwitchCount` | 第二级 UCB 切换次数（不同 `utid` 才 +1），不计入内核切换与切换债 | **`UltDispatcher.ultSwitchCount` 直接维护** |
| `invalidLockOpCount` | 非持有者/孤儿锁 `UNLOCK` 被拒累计次数 | 存储在 **`SyncIpc.invalidLockOpCount`**（由 `syscall.ts` 命中 `unlock===null` 时递增，`clear()` 归零） |
| `abnormalLockExitCount` | KSE 或 UCB 持锁退出产生孤儿锁（`ORPHANED`）累计次数 | **由 `SyncIpc.exit()` 直接累加**（`clear()` 归零） |
| `kernelDebtTicks` / `kernelDebtTicksTotal` | 单个 KSE 未偿还内核债；全局累计产生的内核债总账 | `Scheduler` 决定哪些切入者产生 +3 切换债（`switchedIn`），并管理 `remainingQuantumTicks` 与重排时机；数值加减与扣减执行在 01 `kernel.ts` |
| `remainingQuantumTicks` | KSE 当前剩余时间片预算 | 创建/入队初值与切换补满、yield 清零、`requeueTail` 由 **`Scheduler`** 管理；每 tick 执行递减由内核执行 |
| `pcb.state` / `pcb.exitTick` / `pcb.mutexHeld` | 进程派生五态、退出时刻与进程当前持锁汇总 | **`ProcessTable.deriveState` 计算五态与 `exitTick`**；`mutexHeld` 由内核遍历非终止 KSE/UCB 的 `heldMutexIds` 汇总 |

---

## 五、测试覆盖说明与原地运行命令

### 5.1 测试文件与数量实测

本目录测试文件为 `tests/integration/a_scheduler.test.ts`，共 **26 个单元/集成/回归测试用例**。已在仓库根目录用原地跨包方式实测：**26 / 26 全部通过**（约 0.8s）；全仓库 `npm run verify` 四步门禁（边界 AST → 全量 `tsc` → Vitest 全量测试 → Vite 生产构建）实测全绿（16 个测试文件 138/138 通过）。

| 分类 | 测试用例（精确名称） | 覆盖要点 |
| --- | --- | --- |
| **调度算法与切换计数** | `scheduler_rr_fair_round_robin_and_priority_preemption` | 单核 RR 公平轮转；单核 PRIORITY 高优抢占与同优先级轮转 |
|  | `KSE 单独在核上执行 YIELD：不新增内核切换计数与切换债务（定稿 L1839）` | KSE 级 `yieldUser` 免切换计数与免 +3 切换债 |
|  | `ULT 按 5 tick 子时间片轮转只增加 ultSwitchCount、绝不增加内核 contextSwitchCount` | 二级 ULT 5 tick 轮转只加 `ultSwitchCount` 不加内核切换 |
|  | `Fiber 不适用 5 tick 子时间片：不主动 YIELD 时即使远超 5 tick 也绝不切换到其它 Fiber` | Fiber 不受 5 tick 子时间片抢占、0 用户栈 |
| **五种模型与连带阻塞** | `test_klt_non_cascade_block` | KLT 阻塞 IO 只卡自己，其余 3 个 KLT `pc` 持续前进，IRQ1 后正常恢复 |
|  | `test_klt_has_both_user_and_kernel_stacks` | KLT 同时持有 4 片内核栈 + 2 片用户栈，纯 KTHREAD `userStackBlockId=0`，退出均释放 |
|  | `test_ult_cascade_block_m1` | 8 个 ULT 共享 1 宿主：1 个阻塞磁盘 IO 其余就绪 UCB `pc` 停滞且 `carrierBlockCascadeTicks > 0`，唤醒后恢复 |
|  | `test_lwp_mn_static_partial_block` | 16 UCB 静态映射 4 LWP（N=4）：1 个 LWP 阻塞只停滞其绑定 UCB，其余 3 个 LWP 继续推进、无 `boundKseId` 迁移，且比 N=2 连带更小 |
|  | `test_fiber_cooperative_no_pool` | Fiber 只在 `YIELD` 才切换且不增加 `contextSwitchCount`，所有 `userStackBlockId === 0` |
| **内核栈与内核债务** | `test_kernel_stack_alloc_reclaim` | KSE 内核栈块 `isKernelStack=true` 4 片，销毁后统一回收，1000 次创建销毁后内核栈片回到基线、页表无残留 |
|  | `test_kernel_debt_ticks_really_charge` | 还债期间 `pc` 不动且时间片同步扣、同时间片内第 16 tick 恢复执行、切换债精确记账 `15+20=35` 不重不漏 |
|  | `backgroundDaemons 默认 true 在 tick=0 就位两个纯内核守护；传 false 使用零栈裸内核` | `kflushd`/`kreclaimd` 在 tick=0 以 KTHREAD 就位、0 用户栈、4 片内核栈；`backgroundDaemons:false` 零 KSE 零栈基线 |
| **IO / DMA 与同步阻塞边界** | `非阻塞 IO_READ 缓存未命中返回 EAGAIN(-11)，不进入 DISK_IO 阻塞且不提交磁盘请求` | 非阻塞读返回 -11、不误阻塞、不提交磁盘请求 |
|  | `pinUserBuf=true 搭配 nonBlock=true 强制阻塞到 IRQ1，完成后 dmaPinCount 精确归零` | 指定钉页参数时非阻塞被强制阻塞至 IRQ1 完成并精确解钉 |
|  | `DMA 发起 ULT 在 IRQ1 完成前中途退出：解钉与延迟回收不遗漏、宿主 KSE 不被永久卡死` | DMA 未完成时 ULT 退出触发解钉与延迟回收，宿主代理标记清理不永久卡死 |
|  | `互斥锁排队等待者中途退出不污染等待队列：锁正常移交给存活等待者，无死锁、无误报孤儿锁` | 对应 `sync.exit` 从 `waitQueue` 剔除死标签修复：队首未持锁等待者退出后不误导锁归属，信号量与持锁清理正确 |
|  | `多核高竞争下互斥锁压力与跨进程同名锁隔离：全部 KLT 有限时间内完成临界区退出，无饥饿死锁` | 多核锁竞争压力 + `${pid}:${name}` 跨进程同名锁隔离 |
|  | `队列块移交后发送方退出不误回收：跨进程共享块与同进程私有块均能由接收者正常持有` | `PUSH_Q` 移交后发送者退出不误回收块所有权，接收者正常持有 |
|  | `非定时阻塞 MUTEX_WAIT 的 blockUntilTick=-1 不会被定时器到期扫描（wakeExpired）误唤醒` | `blockUntilTick=-1` 哨兵不被定时扫描误唤醒 |
| **实例隔离与确定性** | `双 Kernel 实例并发零串扰：交替 step 与独立连续 step 的指标快照完全一致` | 两个 `Kernel` 实例独立 `Scheduler`/`ThreadTable`/`SyncIpc` 零全局可变状态串扰 |
| **本组修复新增的专项回归测试** | `多核 PRIORITY 限量精准抢占：单高优只切一核，多候选优先让最低优先级槽位且有空槽不超抢` | 独立 `Scheduler` 级：验证单候选只切 1 核、多候选配对最低优先级牺牲者、空槽吸收不抢占、抢占后优先级不变量 |
|  | `setCpuCount 缩容回收被裁核上的孤儿 RUNNING，Kernel.configure 轻量缩容后所有线程仍在有效核上轮转` | 覆盖独立 `Scheduler.setCpuCount` 与真实 `Kernel.configure({cpuCount})` 轻量路径，验证无越界 `cpuId`、全部线程持续轮转且 `verify()` 无违规 |
|  | `deriveState 空子状态不误判 TERMINATED 且不写 exitTick（覆盖 S6 纯世界通道业务进程回归）` | 覆盖五态派生优先级矩阵、空数组保护、`exitTick` 幂等，以及真实 `S6` 场景 `pid=701` 纯 `worldDriven` 进程不误标退出 |
| **方案 §12.1 必测项** | `test_workload_kinds_behavior_and_split_io` | 7 类负载在独立 8 核 G4 内核跑 3000 tick：`IO_HEAVY` `diskIoBlockedPermille >= 600`、`NET_SESSION` 网络阻塞高且磁盘为 0 不误判磁盘短寿，其余五类校验各自行为特征与 `verify()` 不变量 |
|  | `test_blocking_syscall_resume_once` | 自包含覆盖阻塞恢复 ①–④ 全项：IO_READ 唤醒后未调度期间 `pendingResult` 已写而 `pc`/`saveAs` 不变、`LOCK` 移交后不重抢、`SEM_WAIT` 移交后不重减计数、空队列 `POP_Q` 及防抢空 `QUEUE_WAIT` 重挂恢复一次完成 |
|  | `test_pcb_state_derivation_and_orphan_lock` | PCB 五态派生优先级与终态保持、孤儿锁 `abnormalLockExitCount`/`ORPHANED` 与非法 `UNLOCK` 计数、跨进程同名锁隔离、`terminateProcess` 进程退出同步与私有资源清理 |

> 方案 §12.1 归口说明：方案 §12.1 指定归 02 负责的 **10 个必测用例现已全部唯一归位**在本目录 `a_scheduler.test.ts` 中（其中 `test_blocking_syscall_resume_once`、`test_pcb_state_derivation_and_orphan_lock` 由 01 在提交 `ff501c8` 从 `01/tests/integration/integration.test.ts` 迁入，且 `test_blocking_syscall_resume_once` 已合并补齐为自包含全项断言版；01 原位置旧用例已删除，全仓无同名重复）。

### 5.2 原地运行命令（从仓库根 `D:\课设\OS-course-design` 执行）

当前仓库根 `package.json` 的 `npm test` 一次跑 01–04 全部测试；**只跑 02 自己的测试**可用以下命令（直接用本地 `node_modules` 中的 Vitest JS 入口，不依赖 `npx` 联网解析，也不受 `.cmd` 包装脚本影响）：

```powershell
# ① 只运行 02 专项测试文件（本目录全部 26 个用例）
node .\node_modules\vitest\vitest.mjs run --root . .\02_成员_进程线程与调度\tests

# ② 运行全项目四包全部门禁（边界 AST → tsc → Vitest 全量 → vite build）
npm run verify

# ③ 单独跑跨机自检（99/100/101 三种子各 10000 tick，核对指纹基线）
npm run selfcheck

# ④ 启动桌面窗口在界面上测试进程/线程/调度（打开后默认为暂停状态，点“运行”推进）
npm start
```

也可以在界面上做如下直观验证（视图一/视图二）：

- **视图一**：切换 `RR` / `PRIORITY` 与 CPU 核数，观察多核 CPU 运行条、进程/线程五态、`kflushd`/`kreclaimd` 的调度执行与上下文切换计数；
- **视图二**：全形态映射实验室切换 `KTHREAD/KLT/ULT/LWP/Fiber`，点“一键 I/O 阻塞对比”观察 KLT 不连带、ULT M:1 连带、LWP 部分连带与 Fiber 协作切换差异，以及 T1 栈片 `96/36/48/4` 实测展示。
