# SimOS：可视化交互式操作系统仿真软件详细设计方案

> 版本：v2.5.5（types.ts 契约冻结候选版：队列公开接口与 BlockRecord.channel、Oracle 序号查询回调带参且作第 4 参注入、MemoryDeps.emitMonitorEvent 单路事件分发与 QUEUE_TRANSFER、IMemoryManager DMA 钉页/IRQ1 解钉与宏 OOM 计数入口、ExecHost/KernelOptions 强类型补齐）
> 核心定位：基于 Electron 的跨平台桌面仿真软件（不是玩的游戏、不设关卡，“类似游戏”仅指实时动态沙盘的视觉与交互观感）
> 核心机制：① 进程/线程全形态完整模拟（KTHREAD、KLT、ULT、LWP、Fiber 与重 I/O 等负载谱系）；② 对向共享双栈计数模型的片池化推广——零预留共享页片池（快=短寿、普通=中寿、慢=长寿，K 可配，空区严格 0 片）；③ 不自报寿命的内核观测 + 32 滑窗在线学习 + 主观寿命选区与上下文聚簇 + 非共享半满页合并腾空。
> 团队约束：4 人分工协作，统一模块契约与代码规范；换电脑部署也能直接使用
> **分工编号铁律（2026-12-28 统一）**：成员与工作包唯一编号为 **01（组长：公共契约/内核总装/Electron 主进程与打包门禁）**、**02（进程线程与调度）**、**03（内存底座与寿命策略闭环）**、**04（系统调用与设备/解释器与场景/跑批器/前端 UI）**，与四个同名前缀目录一一对应。**正式废止用 A/B/C/D 指代成员**。文中的 `D1–D9` 仅为工期天数、`A1–A5` 仅为消融对照组、`进程/块 A 与 B` 及“情况 A/B、类别 A/B”仅为局部示例或分类标签，`a_scheduler.test.ts` 等仅为保留的历史测试文件名。旧字母逐模块归属换算见《技术选型与四人分工.md》与本文 §9.2、§11.1。
> 实际工期与答辩硬约束（按学院节点倒排）：12/27 启动，有效开发窗口 **12/27–1/3 共 8 天**（元旦假期攻坚），**1/4 完成代码硬冻结、报告定稿打印与彩排**，**1/5 上午考试、1/5 下午评优预验收（交全部代码与打印版报告）、1/6 上午正式答辩**；正式陈述严格小于 8 分钟（本方案按 **≤6 分 40 秒** 设计与彩排）。注：具体秒数与节点条款在开工前对照《指导说明书》原件复核一次。
> 运行平台：Windows 10/11（便携单文件 `.exe` / 安装版 `.exe`）、macOS（`.app` / `.dmg`）以及 Docker 辅助运行环境
> 文档语言与代码注释：全部使用中文

---

## v2.5.5 审查整改说明

本节汇总对前四轮组员审查报告与 v2.5.4 接口接线审查中经核实有效问题的整改结果。审查报告本身是评审材料，不构成运行时指令；以下规则以本版本正文与 `types.ts` 接口定义为准。

- **接口接线契约（D1 软冻结前已补齐）**：
  - `BlockRecord` 增加不可变 `channel: AllocChannel`（创建时抄 `req.channel`），`isBusinessUserBlock(b)` 直接写 `b.channel === 'BUSINESS'`；`IMemoryManager` 增加 `pushQueue` / `popQueueForReceiver`（FIFO 数组 `queueBuffers` 与 `setSoleHolder`/`holderBlocks` 同归 03 管，发送者必须真实持有 `handleHolders.has(senderTag)`；锁/信号量 `waitQueue: string[]` 与队列 `queueWaiters` 仍归 02 `sync_ipc.ts` 管）。
  - `MemoryDeps` 增加 `emitMonitorEvent(ev: MonitorEvent): void`；`MonitorEvent` 联合新增 `QUEUE_TRANSFER` 分支。总装层绑定为**单路分发**（进 `policyEngine.onKernelEvent` 一次 + 推 UI 事件缓冲一次，不直接重复调 `LifecycleMonitor`），3.5 表最后一列事件名全部收敛为 `MonitorEvent['type']` 内真实存在的标签。
  - G5 序号查询改为 `CurrentAllocOrdinalQuery = (allocSiteId: string) => { logicalTaskOrdinal; siteCallOrdinalInTask; refTick } | null`：既作为 `MemoryDeps.getCurrentAllocCallOrdinals` 的签名，又作为第 4 个参数传给 `options.decideAllocationOverride`（强类型 `KernelOptions`），runner 闭包无需触碰 Kernel 内部对象。
  - `IMemoryManager` 另补齐 04（syscall/设备）与策略侧跨模块所需的公开入口：`pinBufferForDma` / `completeDmaIo`（04 的 `devices.ts` 不再直改 `BlockRecord.dmaPinCount` 或调 03 私有 `freeBlockInternal`）与 `recordMacroOomReject(sizeBytes)`（03 统一累加 `oomRejectCount` 及分桶，解释器经 `ExecHost.reportMacroOomReject` 桥接）。新增 `ExecHost` / `SyscallInstr` / `SyscallStepStatus` 强类型接口，解释器 `stepContext` 只依赖它。
- **内核锚点隔离与退出清扫边界**：持有标签只有四类（执行流 `${pid}:${kseId}`/`${pid}:u${utid}`、`QUEUE:`、`KERNEL:DEFERRED_RECLAIM`、`KERNEL:ANCHOR`）。内核页缓存与 Socket 缓冲固定挂 `'KERNEL:ANCHOR'`，只由 04（设备/页缓存侧）先删索引再调 `kernelFreeInternal`；线程/进程退出清扫只处理 `b.channel === 'BUSINESS'` 的业务块，栈块只按栈字段释放。用户 `sys_free`/`PUSH_Q` 拒绝栈块与内核缓冲块。
- **持有者索引与 DMA 延迟幂等**：`holderBlocks` 全量索引未释放块，`setSoleHolder` 唯一同步正反向账本（首次挂载标签：`KERNEL_BUFFER` 用 `'KERNEL:ANCHOR'`，其余用 `creatorUtid !== null ? pid+':u'+creatorUtid : pid+':'+kseId`）。`deferredMappingCount` 只在 `ProcessPageTableHandle`；`freeBlockInternal` 幂等判 `b.freed` 与 `pendingExitReclaim`（`'DEFERRED_COMPLETE'` 模式放行 IRQ1 收尾），真正释放统一清 `deferredBlockIds` 并复位 `pendingExitReclaim=false`；纯共享延迟块不触碰私有 handle。
- **阻塞恢复与 `waitQueue` 统一 `execTag`**：`waitQueue` 只存执行流标签字符串，经 `resolveExecByTag` 解析。收尾拆两类：结果投递类读 `pendingOp.pendingResult`；`POP_Q` 现场消费类调 `memory.popQueueForReceiver` 处理 `'OK'/'INCOMPATIBLE'/'EMPTY'` 三态（EMPTY 保留 `pendingOp` 连同宿主重新 `QUEUE_WAIT` 阻塞）。ULT `blockedOnBehalfOfUtid` 唤醒期保留，仅收尾完成末尾清零。`LOCK` 直接授予队首；`SEM_POST` 队非空移交许可 `count` 不变。
- **池抽象与 G3 原池借还**：`availablePoolSize` / `takeFrameFromPool` / `allocFrameGroup` 统一池操作，原子完成来源池移除与 `ownedPfns`/`owner` 更新；无 `infrastructureFreePfns`。G3 栈跨区最小 PFN 借用后按 `infraOriginZone` 原路归还 `privateFreePfns`；G4/A* 栈用 `takeFrameFromPool(fallbackZoneId)`。
- **S4/S6 固定到达与代表通道**：`BatchArrivalPlan` 精确 `emitTick` 投递；S4 复用主 KSE 作快通道 + 1 个慢 KLT（精确 2 KSE），S6 直接复用主 KSE（精确 1 KSE），全部 `worldDriven` 且 `WORLD_CHANNEL` 阻塞隔离。`logicalTaskOrdinal` 世界层用负整数、脚本用非负无碰撞编码；Oracle 临时上下文 `bridgeCallKey` 用 `try/finally` 设置与清空；自然释放走 `releaseNaturalByTimer` 且按值相等清变量；实测 `behaviorTag` 为 `'BT_UNKNOWN'`。
- **寿命档单源与指标口径**：`decision.lifeClassUsed: LifeClass` 为内存层选页与建页 `pageLifeClass` 唯一来源；`kernelDebtTicksTotal` 只在产生点加一次；`MetricsSnapshot` 41 个数值字段；`blocksFreedCount` 计 `SYS_FREE`+`TIMER_FREE`；`oomRejectCount` 统一由 `recordMacroOomReject` 记 1+3 次全败。`siteTag='N'+k`，`SITE_*` 计算导出；defrag 只查 `pageKind === 'USER_PRIVATE'`；全回收测试用 `backgroundDaemons: false` 裸夹具；AST 扫描覆盖策略与世界目录；不提交根 `.npmrc`。

---

## 目录

1. 导师指导意见与团队决策逐条对齐、软件边界
2. 总体设计：游戏级动态视觉与交互观感的桌面仿真软件
3. “完整操作系统功能”模拟范围与进程/线程全形态规格（核心）
4. 内存组织模型：对向共享双栈的计数层推广——零预留共享页片池与寿命标签区
5. 核心灵魂：不被告知寿命，OS 如何感知“快、普通、慢”生命周期（机制创新一、二）
6. 核心决策：寿命亲和选区、页片上下文聚簇与半满页合并腾空（机制创新三）
7. 桌面软件界面设计、预设仿真场景与策略对比模式（无游戏关卡设定）
8. 实验矩阵、统计指标与可复现性验证
9. 技术栈、工程目录、接口契约与“防偷看未来”硬隔离
10. 桌面软件打包与跨平台/Docker 部署、验收标准操作手册（SOP）
11. 4 人压缩工期排期（12/27–1/6 真实日历倒排）、每日门禁与模块开发规范
12. 测试计划、答辩 PPT 结构与导师高频追问应答（Q&A）
13. 风险清单与砍单保核心优先级

---

## 1. 导师指导意见与团队决策逐条对齐、软件边界

### 1.1 需求与设想逐条映射表

| 来源与原始要求 | 本方案的落地回应（对应章节） |
| --- | --- |
| **导师**：做一个类似于游戏的软件，但不要做成玩的游戏、不要关卡 | 用暗色科技风 Canvas 实时沙盘、页片染色动画、份额伸缩条、节点映射连线与即时交互营造游戏级观感；定位严格为**桌面仿真软件**，只提供“预设仿真场景（参数组合）”与客观指标对比，无任何闯关玩法（第 2、7 章） |
| **团队决策**：要做成软件而不是 HTML 文件 | 用 **Electron + electron-builder** 打包原生桌面应用：Windows 便携单文件 `SimOS-Portable.exe` / 安装包 `.exe`；macOS `SimOS.app` / `.dmg`。有自己的窗口、图标、原生菜单与原生文件另存对话框（第 9、10 章） |
| **导师**：模拟完整操作系统及功能、无真实硬件设备 | 模拟进程/线程五态、多核 CPU 调度、系统调用与锁/信号量、页式虚拟内存与页表（`vpn→pfn`）、虚拟磁盘文件与页缓存、模拟 I/O 与中断 IRQ1/IRQ2、内存分配与回收全闭环（第 3、4 章） |
| **团队关键点**：进程/线程完整模拟所有形态（重 I/O、内核级、轻型等） | 实现模型覆盖内核线程 KTHREAD、内核级 KLT（1:1）、用户级 ULT（M:1 连带阻塞）、轻量级 LWP（M:N 映射）、协程纤程 Fiber；负载形态覆盖重 I/O、计算密集、交互、批处理、常驻、实时六类；差异体现在真实调度、阻塞与 16KB 内核栈内存开销上（第 3.2 节） |
| **导师**：各区域有标签，OS 主观决定分配，不只是 First-Fit/Best-Fit | 区域带**寿命标签**：**快（短寿命）、普通（普通寿命）、慢（长寿命）**。由 `SubjectiveRouter` 根据推断寿命与置信度主观选区，并在区内做上下文页片聚簇与半满页合并腾空，输出可解释 `reasonCode`（第 5、6 章） |
| **团队设想**：双栈“你多我少、动态增减、相遇即满”，且**不预先界定多大内存属于哪个区、用多少是多少、没用区域就是空区域、只划位置不定大小** | 采纳片池化升维方案（第 4 章详述为什么纯条形多栈不适合 >2 区）：总内存为 **4096 片独立的 4KB 物理页片**，全区共享一个**公共空闲片池 FreePool**；**不设任何初始配额、最小保留或最大上限**。区域只拥有它当前实际使用的页片集合 `Owned_z`，**空区 `Owned_z` 为空集（0 片）**；谁多申请就从公共池多领片（公共池变少），页片全空立刻归还公共池（释放伸展空间），公共池片数为 0 即达页框扩张上限（相遇不可领新页） |
| **导师**：上帝视角和逻辑，但通过某种形式知道生命周期，**不是直接告诉它活多久** | `sys_alloc` 只传 size 与共享标志；靠内核追踪器 Monitor 观测系统调用序列、I/O 阻塞占比、fd 账本与历史真实释放寿命，在线学习推断三档寿命标签与置信度；脚本与静态扫描 + 未来盲测单测防偷看未来（第 5、9 章） |

### 1.2 明确“不做什么”（红线清单）

1. **不做游戏关卡、闯关任务、通关评分、胜负徽章**。界面所有负载预设只叫“仿真场景（Scenario）”，效果对比只用客观统计指标。
2. **不设区域固定配额、最小保留配额、初始领地页数**。严禁在代码里写“快区固定分 1365 帧、慢区最少保留 512 帧”之类的逻辑（唯一的对照组 G3 为了对比实验故意实现固定配额，但主方案 G4 绝对零预留）。
3. **区域绝不私囤空闲页片**。主方案 G4 强制铁律：任何一个物理页片只要内部最后一个存活槽/对象被释放，**立即脱离该区归属并归还公共空闲片池 `FreePool`**。因此在任意时刻都有恒等式：`公共空闲片数 + Σ 各区名下页片数 = 4096`（没有任何一片空闲内存被私下圈占）。
4. **寿命标签不是“存活秒数自报”**：`sys_alloc(sizeBytes, isShared)` 参数中没有寿命；脚本 `MALLOC` 指令也没有寿命参数；场景生成器里的负载提示字段绝不进入策略层（静态扫描脚本强制检查）。
5. **绝不提前释放用户仍在使用的私有内存**。合法释放只有：① 任务主动 `sys_free`；② 内核自身页缓存/Socket 缓冲在 fd 关闭引用归零或缺片按需 LRU 时由内核回收（内核自有内务，`dmaPinCount > 0` 正在 DMA 的块暂缓）；③ 进程/线程退出时内核回收其地址空间与内核栈。全系统逻辑 UAF 恒为 0。
6. **全整数确定性模拟**：禁止 `Math.random()`，统一用 32 位整数 `mulberry32`，禁止未来真值进入 `src/core/policy/`。

---

## 2. 总体设计：游戏级动态视觉与交互观感的桌面仿真软件

### 2.1 软件定位与名称

- 软件名：**SimOS**（窗口标题：`SimOS — 可视化操作系统仿真平台`）
- 产品形态：**Electron 跨平台桌面软件**（Windows `.exe`、macOS `.app`/`.dmg`，独立窗口与原生菜单）。
- 一句话介绍（PPT 封面）：
  > SimOS 是一款桌面端操作系统仿真软件：它模拟了包含全形态进程/线程（内核级、用户级、轻量级、协程以及重 I/O、计算密集等负载）的多核虚拟计算机。借鉴双栈共享连续空间“你多我少、动态消长”的思想，操作系统把物理内存组织成零预留的共享页片池与带寿命标签的分流区，在不被告知任务寿命的前提下，通过内核行为追踪与历史释放学习推断生命周期，把不同寿命的内存需求主观聚簇到同寿命页片中，使页片整批腾空归还公共池，大幅降低碎片与内存枯竭。

### 2.2 系统分层架构图

```text
┌─────────────────────────────────────────────────────────────────────────────────────┐
│ SimOS 桌面应用外壳（Electron）                                                       │
│  • 主进程 electron/main.cjs：原生窗口、菜单、原生“另存为”对话框与文件写入             │
│  • 预加载脚本 electron/preload.cjs：contextBridge 暴露安全导出接口 simosNative        │
└──────────────────────────────────┬──────────────────────────────────────────────────┘
                                   │ 渲染进程内直接运行纯 TS 引擎（零网络、零 IPC 帧传输开销）
┌──────────────────────────────────▼──────────────────────────────────────────────────┐
│ 表现层 src/ui/（只负责渲染与交互）                                                   │
│  • 64×64 物理页片染色矩阵（深灰公共空闲片 / 橙快区片 / 绿普通区片 / 蓝慢区片）         │
│  • 顶部“动态份额伸缩条”（各区当前实际片数比例 + 公共池留白，直观展示双栈式你多我少）   │
│  • 全形态进程/线程三层连线图（CPU核 ↔ KSE/LWP ↔ UCB/Fiber）、决策旁白与认知面板        │
└──────────────────────────────────────┬──────────────────────────────────────────────┘
                                       │ 只读快照 Snapshot + 用户控制命令
┌──────────────────────────────────────▼──────────────────────────────────────────────┐
│ 内核与策略层 src/core/（纯 TypeScript，不依赖 DOM，Node.js 无头实验同源运行）          │
│  ┌──────────────────────┐ ┌───────────────────────┐ ┌─────────────────────────────┐ │
│  │ 进程线程与调度子系统 │ │ 生命周期感知子系统     │ │ 内存管理子系统               │ │
│  │ 全形态 PCB/KSE/UCB   │ │ LifecycleMonitor      │ │ SharedFramePool 公共片池    │ │
│  │ 内核调度(KLT/LWP等)  │ │ ProfileStore 在线画像  │ │ 寿命标签区数组 zones[K]     │ │
│  │ + ULT 用户态二级调度 │ │ 在线双通道寿命推断     │ │ 区内槽位与上下文页片聚簇    │ │
│  │ 锁/信号量/共享队列   │ │ 资源锚点依附关联       │ │ 半满页合并腾空 Defrag       │ │
│  └─────────┬────────────┘ └───────────▲───────────┘ └──────────────▲──────────────┘ │
└────────────┼───────────────────────────────┼─────────────────────────┼────────────────┘
             ▼ 系统调用（sys_alloc 只带 size） │                         │ 分配/整片归还/页表改写
┌────────────────────────────────────────────┴─────────────────────────┴────────────────┐
│ 模拟世界执行层 src/world/（任务脚本与外部激励）                                        │
│  • 微指令解释器（脚本只有行为指令，无寿命标注）                                        │
│  • 场景计划生成器（固定种子 PRNG 生成外部到达与设备事件，每个任务独立 localRng）        │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. “完整操作系统功能”模拟范围与进程/线程全形态规格（核心）

### 3.1 六大子系统闭环概览

| 子系统 | 本软件模拟的真实内核功能 | 界面可视化 |
| --- | --- | --- |
| ① 进程与线程管理（全形态） | 内核线程/内核守护进程、普通重型进程、KLT（1:1）、ULT（M:1）、LWP（M:N）、协程 Fiber；五态状态机与 PCB 派生状态；PCB/KSE/UCB 与 16KB 内核栈内存分配 | 左栏进程/线程树面板：展开查看 ULT/LWP 映射、模型标签、KSE 状态圆点与栈内存占用；异常持锁退出红色告警角标 |
| ② 多核 CPU 与两级调度 | 1/2/4/8 虚拟核；时钟 tick；内核实体调度（RR / PRIORITY）+ 进程内 ULT/Fiber 二级调度（MLFQ 按砍单表默认不实现）；上下文切换与内核整理 CPU 债务（`kernelDebtTicks`） | 顶部多核 CPU 运行状态灯带；上下文切换计数与就绪队列 |
| ③ 系统调用与同步 IPC | 系统调用总线；互斥锁、计数信号量 PV 操作、共享队列与跨线程句柄所有权移交、引用计数 | 互斥锁持有者/等待队列面板、共享队列积压与跨线程释放计数 |
| ④ 页式虚拟内存与标准页表 | 4KB 页片；标准 `vpn → pfn` 页表（无自定义页内偏移字段）；标准 MMU 公式 `PA = PTE[Math.floor(VA/4096)].pfn*4096 + (VA % 4096)`；内核对象句柄间接寻址支持槽位整理 | 点击块显示“句柄 blockId → 逻辑 VA → 页表项 vpn→pfn → 物理页片偏移”完整链路 |
| ⑤ 虚拟文件与外设 I/O（无真实硬件） | inode 文件表、页缓存 Page Cache、虚拟磁盘请求队列与寻道传输延迟（IRQ1 中断，支持 DMA 直写用户缓冲钉页 `pinUserBuf`）、虚拟网络 socket 事件与 IRQ2 中断、定时器 | 磁盘/网络设备状态条、IRQ 闪烁与页缓存占用统计 |
| ⑥ 寿命感知与页片池内存管理 | 零预留共享页片池、寿命标签大区（默认快/普通/慢三区）、Monitor 寿命推断、主观选区、上下文聚簇、非共享半满页合并腾空（direct reclaim 扣预算） | 64×64 页片染色矩阵、动态份额伸缩条、公共空闲池水位曲线 |

### 3.2 进程与线程全形态建模（本方案关键重点，全部真实实现）

按 OS 标准分类，把“**执行流实现模型**”、“**负载行为形态**”、“**系统角色**”三个正交维度全部建模：

#### 3.2.1 第一维度：线程/执行流的实现模型

操作系统内核的 CPU 调度器**只能直接调度“内核调度实体”（KSE，Kernel Scheduling Entity）**。不同用户线程与 KSE 的映射关系构成了经典的多线程模型：

| 实现模型 `ThreadModel` | 中文名称 | 映射关系 | 内核是否直接感知 | 创建与切换开销（模拟设定） | 阻塞行为（核心差异） | 典型内存与寿命特征 |
| --- | --- | --- | --- | --- | --- | --- |
| `KTHREAD` | **内核线程 / 内核守护进程** | 直接占用 1 个 KSE | 直接调度 | 创建分配 TCB + 16KB（4 页片）内核栈；切换记 3 tick 内核债务 | 内核态后台循环（如刷盘守护 `kflushd`、页回收与整理守护 `kreclaimd`），I/O 阻塞只影响自身 | 内核栈随线程长驻；内核缓冲锚定内核资源 |
| `KLT` | **内核级线程** | **1 用户线程 : 1 KSE（1:1）** | 直接感知每个 KLT | 创建分配 TCB + 16KB（4 片）内核栈 **以及 8KB（2 片）用户栈**（KLT 运行用户态代码用用户栈，陷入系统调用/中断才切 16KB 内核栈；**只有 KTHREAD 无用户栈**）；内核上下文切换记 3 tick 内核债务 | 某 KLT 阻塞系统调用只挂起自己，同进程其它 KLT 继续在其他 CPU 核上运行 | 多线程并行申请释放，分配/释放上下文清晰 |
| `ULT` | **用户级线程** | **M 用户线程 : 1 KSE（M:1）** | 内核调度器只看宿主 KSE，看不见单个 ULT | 由进程内用户态调度器 `UltDispatcher` 管理（模拟 8KB 用户栈块）；切换只在用户空间轮转（记 `ultSwitchCount`，不耗内核上下文切换债务） | **M:1 经典缺陷还原：任一 ULT 发起阻塞 syscall，宿主 KSE 整体被内核置为 BLOCKED，同组其它就绪 ULT 被连带卡住无法推进！** | 轻量高并发但受单载体阻塞限制 |
| `LWP` | **轻量级进程（混合 M:N）** | **M 用户线程 : N 个 LWP 实体（1<N<M）** | 内核调度 N 个 LWP，进程内库映射 M 个用户线程到 LWP 上 | 创建 LWP 分配 16KB（4 片）内核栈（比纯 ULT 省、比全 KLT 省）；用户栈由映射在其上的 UCB 持有（每 UCB 2 片），LWP 实体本身不额外重复分配用户栈；本版采用**固定静态 M:N 映射**（默认砍动态重绑定以保工期） | 某 LWP 阻塞时，其静态承载的 UCB 连带等待，其余非阻塞 LWP 上绑定的 UCB 继续推进；同一时刻并行运行的 UCB 数 ≤ 非阻塞 LWP 数 N | 兼顾并行度与内核栈开销（栈开销与连带阻塞程度随 N 变化） |
| `FIBER` | **纤程 / 协程** | 运行在某个 KSE 载体内部的协作流 | 内核完全不感知（只看到载体在跑） | 极小上下文记录；不单独分配物理栈块（`userStackBlockId = 0`，解释器层独立 `ExecContext` 状态机保存现场，物理用户栈开销记为共享宿主栈的简化约定）；只能主动 `YIELD` 让出，不被时钟中断单独抢占 | 主动 `YIELD` 回到协程队列；用非阻塞 syscall（`nonBlock=true`）遇忙立即返回 EAGAIN 再 `YIELD`（模拟异步 I/O 协程），不会拖死载体 | 海量并发小上下文，小块缓冲极短寿命特征显著 |

> **Fiber 现场保存诚实说明（防考“零栈内存怎么保存协程现场”）**：真实栈式 Fiber 挂起在函数中点时需保存寄存器与调用栈；本模拟中 Fiber 的现场由解释器为每个 UCB 分配的独立 `ExecContext`（`pc`/`currentFunc`/`localVars` 状态机）保存，类似语言级**无栈协程/状态机对象**；`userStackBlockId = 0` 表示“不额外申请模拟物理用户栈块、物理开销模型记为共享宿主栈额度”，是显式简化的内存开销约定，不宣称真实硬件栈式 Fiber 零内存可运行。

> **术语严谨说明（防老师考 LWP 概念）**：
> “轻量级进程 LWP”在教材中有两层常见含义：① 相对“重型进程（独立完整地址空间、页表和资源账本、创建开销大）”而言，共享地址空间与 fd 表的轻量执行实体（如线程）；② Solaris 式 M:N 模型中连接用户线程与内核的中间调度层 LWP。本软件两种含义都在界面标注：普通独立页表进程标为“重型进程（Heavy Process）”，共享地址空间的内核调度实体标为“LWP/内核实体”，并在 M:N 模型中显式画出 `M 个 UCB ↔ N 个 LWP` 连线。

#### 3.2.2 第二维度：按负载与执行特征划分的全谱系行为形态

| 行为形态 `WorkloadKind` | 中文名称 | 运行特征参数 | 内存申请特征（寿命与大小） | 内核可观测的运行指标 |
| --- | --- | --- | --- | --- |
| `IO_HEAVY` | **重 I/O 型（磁盘 I/O 密集）** | 每次 CPU burst `2~8` tick → 发起**磁盘 I/O** 阻塞 `30~100` tick；按执行实体归一的磁盘 I/O 阻塞占比 **≥600‰**（与网络等待分开统计，口径见 5.2.2） | 频繁申请小块磁盘缓冲（128B~1KB 多槽页片内槽位），随单次 I/O 回合快速周转释放 | 实测 `diskIoBlockedPermille` 高、`avgCpuBurstTicks` 短 |
| `NET_SESSION` | **网络会话重等待型** | 循环 `RECV` 等待网络到达阻塞 `40~200` tick，网络等待占比高但属于连接驻留循环 | 会话级缓冲持有一个连接周期（普通~中寿命），非即办即走 | `netBlockedPermille` 高、`activeSocketFdCount` 多（Monitor 不误判成磁盘批处理短寿） |
| `CPU_HEAVY` | **计算密集型** | 连续纯计算 `80~300` tick 不阻塞（多次耗尽时间片），极少 I/O | 中大对象数组/矩阵（4KB~64KB 独占整数组页片），整轮计算期间持有不释放，计算完一次释放 | `diskIoBlockedPermille` 低、`avgCpuBurstTicks` 长、RUNNING 占比高 |
| `INTERACTIVE` | **交互响应型** | 定时器周期唤醒（每 100 tick）→ 短处理 `5~20` tick → 睡眠；优先级高（0~2） | 小~中块交互状态与事件缓冲（256B~2KB），寿命与交互周期同步 | 定时器周期唤醒特征、优先级高、响应延迟短 |
| `BATCH` | **后台批处理型** | 阶段式运行（跑 60 tick 处理一批 → 短停顿），优先级低（6~8） | 批次开始集中申请一批工作块（512B~2KB 多槽页片为主），批次末集中 `free`——**显著成批同生共死** | 分配/释放呈周期脉冲，同调用上下文寿命方差小 |
| `DAEMON` | **常驻服务型** | 初始化后无限事件循环（`LISTEN/ACCEPT/poll`），长期不退出 | 启动阶段一次分配配置池（极长寿）；循环中为每个连接/包分配会话/包缓冲（**不同调用点寿命截然不同**） | 持有长期监听 fd 与活跃连接 fd、`isRecurringLoop=true` |
| `REALTIME` | **实时约束型** | 周期 `100` tick 释放任务，要求 `80` tick 内完成 `30` tick 计算，超时计违约 | 小而固定的实时缓冲（64B~1KB），要求快速周转 | `deadlineMissCount`、优先级 0、抢占低优先级任务 |

> **六类负载命名口径统一**：报告与界面主展示 **“重 I/O 型（细分磁盘重 I/O 与网络长等会话两类脚本模板）、计算密集型、交互响应型、后台批处理型、常驻服务型、实时约束型”** 六大行为谱系，外加重 I/O 内部“磁盘 I/O 重”与“网络等待重”两种子形态，保证老师问“重 I/O 都模拟了吗”时既有磁盘吞吐型也有网络长连接型。`WorkloadKind` 联合类型增加 `'NET_SESSION'` 枚举值，共 7 个字面量（涵盖六类负载谱系，其中 I/O 类细分 2 个脚本模板），内部类型对应 `WorkloadKind` 统一为 `'IO_HEAVY' | 'NET_SESSION' | 'CPU_HEAVY' | 'INTERACTIVE' | 'BATCH' | 'DAEMON' | 'REALTIME'`。

#### 3.2.3 全形态两级调度与内存开销规则（负责人 02；栈片物理分配由 03 提供）

1. **第一级：内核调度器 `KernelScheduler`** 只管理 `KSE`（进程主实体、`KTHREAD`、`KLT`、`LWP`）。
   - 时间片默认 `quantum = 20` tick。
   - **内核开销统一用 `kernelDebtTicks`（内核债务 tick）真扣 CPU 预算**：上下文切换给相关 KSE 记 `kernelDebtTicks += 3`；同步救急碎片整理直接给调用方 KSE 记 `kernelDebtTicks += costTicks`。CPU 每次分给该 KSE 一个调度时间片（默认 `remainingQuantumTicks = 20`）时按以下精确规则结算（与时间片扣减严格对齐，不出现第 21 tick 跨片歧义）：
     ① 还债期间不推进用户 `pc`、不算有效用户指令，`kernelDebtTicks` 与 `remainingQuantumTicks` **同步 1:1 扣减**；
     ② 若 `kernelDebtTicks < remainingQuantumTicks`：在本调度段内先还完债务，**剩余 `remainingQuantumTicks` 预算立即继续执行用户指令，不因还过债而额外切出或触发一次上下文切换债务**；
     ③ 若 `kernelDebtTicks >= remainingQuantumTicks`：本次时间片全部用于还债（还欠的 `kernelDebtTicks` 结转到后续调度段继续扣），时间片耗尽后按 RR/PRIORITY 规则正常重排；
     ④ 这样无论是上下文切换还是碎片整理，消耗的都是真实 CPU 时间与真实时间片，绝不白嫖。
2. **第二级：用户态调度器 `UltDispatcher`** 管理进程内的 `UCB`（`ULT` 或 `FIBER`）。
   - 每个 `UCB` 有独立 `ExecContext`（`pc, currentFunc, localVars, callFrames, pendingOp, rngState`）。ULT 的用户栈从所属进程地址空间申请 8KB（2 页片）模拟内存块；**Fiber 不预建固定栈池、不单独分配物理块，`userStackBlockId` 恒为 `0`**（共享当前宿主 KSE 的栈空间与局部变量上下文池）。
   - 当载体 KSE 在虚拟 CPU 核上获得 `budgetTicks` 执行预算时交给 `UltDispatcher.step` 分配给当前绑定的可运行 UCB（ULT 子时间片 5 tick；Fiber 到主动 `YIELD` 为止）。
   - **M:1 连带阻塞真实实现**：ULT 调**内核阻塞型 syscall**（阻塞磁盘 I/O `sys_read`、`SOCK` 阻塞等待 `NET_POLL`、未获锁 `LOCK`、`SEM_WAIT`、空队列 `POP_Q`/`QUEUE_WAIT`、`JOIN_WAIT`）时，内核 syscall 总线只认识宿主 `kseId`，直接把宿主 `KSE` 置为 `BLOCKED`——于是同宿主下所有其它就绪 `UCB` 在阻塞期间都拿不到 CPU 预算（`pc` 原地不动），内核累加统计 `carrierBlockCascadeTicks`；磁盘/网络中断唤醒时只唤醒宿主 KSE，恢复后 `UltDispatcher` 让完成的 ULT 拿到结果继续跑，其它 ULT 随之恢复运行。**用户级定时 `SLEEP` 不连带宿主（写死规则）**：ULT 执行微指令 `SLEEP` 只把该 UCB 置为定时等待（`state='BLOCKED'`、`blockReason='SLEEP'`、记录 `blockUntilTick = now + ticks`），`UltDispatcher` 立即切换宿主载体预算给同组其它就绪 UCB；只有当宿主 KSE 下**没有任何就绪 UCB** 时，宿主 KSE 才进入 `SLEEP` 定时睡眠至最近到期时刻（避免宿主空转）。KSE 自身执行 `SLEEP` 直接挂起该 KSE 自身。因此 ULT 的 OOM 重试 `SLEEP 20` 只暂停发起者自己，不会冻结同组兄弟 ULT。
   - **M:N 静态映射与部分阻塞（本版默认实现，动态重绑定已按第 13.1 节第 3 顺位砍除）**：创建 UCB 时按确定性哈希/轮转把 M 个 UCB 固定绑定到 N 个 LWP（创建后 `boundKseId` 不迁移，不做跨 LWP 重绑定）。某 LWP 阻塞时仅其承载的 UCB 连带停滞，其余非阻塞 LWP 上的 UCB 正常推进；同一时刻运行 UCB 数 ≤ N。对比实验 T3 直接改变静态比例 N（如 M=16 下 N=2 对比 N=4）观察停滞 tick 与栈开销权衡。
3. **内核线程 KTHREAD**：`isKernelProcess=true`，无用户栈（`userStackBlockId = 0`），其内核栈映射统一登记在全局内核映射表 `kernelPageTable`（而非某进程用户页表），直接在内核态执行内置微指令函数（如 `kflushd` 每 100 tick 写回脏页缓存、`kreclaimd` 执行非紧急半满页合并腾空，以及缺片救急时内核派发的按需页缓存 LRU 回收），常伴系统全程运行。

#### 3.2.4 核心数据结构（`src/core/types.ts`）

```ts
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
```

> 再次强调：`PCB.workloadHintForScenario` 只供世界执行层解释器知道要按哪个行为脚本模板跑，**严禁传入 `KernelAllocRequest`，严禁出现在 `src/core/policy/` 代码逻辑中**（由剥离注释后的 `check_boundaries.mjs` 自动检查）。

### 3.3 创建、退出、PCB 状态派生与合法回收规则（调度侧主责 02，块/页表回收协同 03，fd/缓存锚点协同 04）

- **创建（栈分配铁律）**：`createProcess` 分配 PID、建独立页表 `pcb.pageTable` 与 `pfnToVpn`（与 `ProcessPageTableHandle` 共享同一 Map/位图引用，`vpn` 从 `1..399999` 私有号段按最低可用号分配、解绑归还复用，见 3.7 第 6 条），建主 KSE（占 4 片内核栈 + **2 片用户栈**，因为默认主 KSE 要跑用户脚本；在 T1 专项 fixture 中若显式声明主 KSE 仅作纯内核载体不执行独立脚本，则其 `userStackBlockId=0` 不领用户栈，T1 四组用户栈统一按 `32/32/32/0` 精确统计），记 `kernelDebtTicks += 15`；`spawnKlt` 新建 `KLT` 型 KSE 并申请 **4 片内核栈 + 2 片用户栈**；`spawnLwp` 新建 `LWP` 载体 KSE 并申请 **4 片内核栈**（`userStackBlockId = 0`，其上运行的用户线程 UCB 各自持 2 片用户栈），静态绑定 UCB 到 LWP（同进程 KSE/UCB 共享 `pcb.fdTable`，创建线程不增加 fd 打开引用计数，仅 `sys_open`/`sys_close` 修改之）；`spawnUlt` 建 UCB 并领 **2 片用户栈**（不新建 KSE）；`spawnFiber` 建轻量 UCB（`userStackBlockId = 0`，**不领物理块**）；纯内核线程 `KTHREAD`（如 `kflushd`、`kreclaimd`）只建 KSE 领 **4 片内核栈**（`userStackBlockId = 0`）。所有内核栈块 `isKernelStack=true` 为独占 4 片组，映射建在 `kernelPageTable`（见 3.7 第 6 条）；用户栈块为非共享独占 2 片组（`sizeBytes=8192` 走 Frame-Group），映射建在所属进程 `pcb.pageTable`，并统一记入 MemoryManager 内部 `stackBlockIds: Set<number>`（含内核栈与用户栈块 ID，用于精确统计存活栈占片；栈块不进寿命学习画像、不发业务 `ALLOC` 事件）。栈分配不经 `SubjectiveRouter` 寿命推断，经 `channel=KERNEL_STACK` 与 `channel=USER_STACK` 走基础设施栈通道（取片与归还按 `poolMode` 执行 4.4/4.5 规则：G3 从各区 `privateFreePfns` 临时借用并原池归还、不占 `ownedPfns`；G4/A* 从 `FreePool` 领并归入 `fallbackZoneId` 的 `ownedPfns`；G1/G2/G6 从 `FreePool` 领标 `owner=-2`）。指标单列 `stackPagesInInfrastructurePool`（当前所有存活栈块 `pfns.length` 之和）、`spawnStarveRetryTicks` 与 `spawnPendingAtEnd`（口径见 8.2）。**栈分配失败时的固定重试（保证各策略创建拓扑一致）**：`createProcess`/`spawnKlt`/`spawnLwp`/`spawnUlt` 申请栈片若遇片源不足，不静默放弃创建、不改变任务拓扑，而是进入按 `arrivalSeq` 排序的 `pendingSpawnQueue`；队首任务每 20 tick 重试，后续任务不得插队。脚本内 `SPAWN_*` 使用 `pendingOp.kind=SPAWN_STACK_RETRY` 保存请求和已创建数量，每次重试只创建剩余部分。**逻辑序号与本地随机种子（无碰撞铁律）**：`spawnOrdinalWithinTask` 为该外部任务内预分配的脚本派生子序号（`0 <= spawnOrdinalWithinTask < 1048576`，超界直接断言报错），且断言 `Number.isSafeInteger(arrivalSeq) && arrivalSeq >= 0 && arrivalSeq < 100_000_000`；脚本侧 `logicalTaskOrdinal` 恒为非负安全整数（与 7.4.1 世界层负整数序号 `-1, -2, …` 数域严格不相交）；`logicalTaskOrdinal = arrivalSeq * 1048576 + spawnOrdinalWithinTask`（外部任务本身 `spawnOrdinalWithinTask = 0`），彻底消除 `(0,1)` 与 `(1,0)` 相加碰撞。所有执行流 `localRng` 初值由纯函数 `mixLogicalSeed(rootSeed, arrivalSeq, spawnOrdinalWithinTask)` 计算（FNV/`Math.imul` 整数混合三个输入并雪崩：`h = (rootSeed ^ 0x9E3779B9) >>> 0` → `h = Math.imul(h ^ arrivalSeq, 0x85EBCA6B) >>> 0; h ^= h >>> 13` → `h = Math.imul(h ^ spawnOrdinalWithinTask, 0xC2B2AE35) >>> 0; h ^= h >>> 16`，绝不使用运行期动态分配的 `kseId`/`utid`，也不让同批子线程共享种子）。
- **`PCB.state` 派生优先级（写死规则防歧义）**：每 tick 末或状态变化后按所属 KSE 与 UCB 重算：
  `任一子执行实体 RUNNING → PCB=RUNNING`；否则 `任一 READY → PCB=READY`；否则 `未启动过 NEW → PCB=NEW`；否则 `任一 BLOCKED → PCB=BLOCKED`；全部 `TERMINATED → PCB=TERMINATED`。界面进程卡片圆点显示派生 `PCB.state`，展开行显示每个 KSE 各自的 `KSE.state`。
- **退出回收与互斥锁纪律**：
  - 脚本正常退出前必须先 `UNLOCK` 释放自身所持互斥锁再执行 `EXIT`；
  - **统一锁所有者纪律**：锁表 `MutexRecord.ownerTag` 记录持有执行流标签（KSE 为 `${pid}:${kseId}`、UCB 为 `${pid}:u${utid}`）；非持有者调用 `UNLOCK` 一律拒绝并累加 `invalidLockOpCount`，不改变锁状态；KSE 与 UCB 退出时均检查自身 `heldMutexIds`，非空则将这些锁置 `ORPHANED`（`ownerTag` 置 null、等待者继续阻塞不唤醒）、累加 `abnormalLockExitCount` 并弹红色告警角标（**绝不静默自动放锁掩盖死锁**）；
  - **统一持有者索引与 `setSoleHolder` 原语**：MemoryManager 内部维护持有者反向索引 `holderBlocks: Map<string, Set<number>>`（持有标签 → 当前仍由它唯一持有的未释放 `blockId` 集合；它索引**全部未释放块**，含 `'QUEUE:'`、`'KERNEL:ANCHOR'`、`'KERNEL:DEFERRED_RECLAIM'` 桶，但退出清扫器只消费业务用户块桶）。持有标签**全系统只有四类**（与 I4-⑤ 一致）：① 执行流标签 `${pid}:${kseId}` 或 `${pid}:u${utid}`；② 队列标签 `'QUEUE:'+queueName`；③ 延迟回收标签 `'KERNEL:DEFERRED_RECLAIM'`；④ **内核锚点保留标签 `'KERNEL:ANCHOR'`**。**内核页缓存与 Socket 内核缓冲块（`isKernelOwned === true` 且非栈块）在分配创建时直接调 `setSoleHolder(b, 'KERNEL:ANCHOR')` 挂在 `'KERNEL:ANCHOR'` 桶下，绝不写 `${pid}:${kseId}` 等申请线程标签**；它们之后只由 04 侧先删 `pageCache`/`socketBuf` 索引项再调 `kernelFreeInternal` 回收（`kernelFreeInternal` 内部走 `freeBlockInternal` 自动从 `'KERNEL:ANCHOR'` 桶移除），线程/进程退出清扫永远碰不到它们，从根本上杜绝“退出清扫绕过 04 侧索引删表直接释放缓存物理页”的 UAF。所有创建挂载与持有者变更**必须调用唯一内部函数 `setSoleHolder(b, newTag)`**（允许新建块初始 `b.handleHolders.size === 0`：此时无旧桶可删；否则断言 `b.handleHolders.size === 1` 并取旧标签从对应 `holderBlocks` 桶删除）：原子设 `b.handleHolders = new Set([newTag])`、`b.refCount = 1`、向新标签的 `holderBlocks` 桶 `add(b.blockId)`。**退出清扫专用判定 `isBusinessUserBlock(b)`**：直接写为 `b.channel === 'BUSINESS'`（`BlockRecord` 自带不可变 `channel` 字段：用户业务块是 `'BUSINESS'`，栈块是 `'USER_STACK'/'KERNEL_STACK'` 通道，内核缓冲是 `'KERNEL_BUFFER'` 通道，天然全部排除且不受延迟块移出 `stackBlockIds` 的影响）。**首次挂载各通道初始 `newTag` 写死为**：内核锚点缓冲（`channel === 'KERNEL_BUFFER'` 或内核非栈缓冲）传 `'KERNEL:ANCHOR'`；其余块（业务块与栈块）统一传 `req.creatorUtid !== null ? req.pid + ':u' + req.creatorUtid : req.pid + ':' + req.kseId`（**ULT 发起的业务块初始持有者就是该 UCB 标签而非宿主 KSE 标签**，保证 ULT 退出按本 UCB 桶精确清扫、不会漏收或错挂在宿主 KSE 名下；栈块随后因 `stackBlockIds` 过滤不受业务桶清扫影响）。`deep` 自检断言：① 所有 `!freed` 块 `holderBlocks` 归属唯一且与 `handleHolders` 完全互逆，`Σ holderBlocks 各桶大小 === 未释放块总数`；② 所有 `!freed && b.channel === 'KERNEL_BUFFER'` 的内核锚点块，其唯一 `handleHolders` 标签以 `'KERNEL:'` 开头（正常态为 `'KERNEL:ANCHOR'`，极端延迟态为 `'KERNEL:DEFERRED_RECLAIM'`），绝不以 `'QUEUE:'` 或 `${pid}:` 开头；③ 内核栈块创建时同时设 `isKernelStack = true` 与 `isKernelOwned = true`。
  - **统一幂等内部释放入口 `freeBlockInternal`**：所有内部清理路径（线程退出、进程退出清理、延迟回收收尾、队列清场）都调用同一个内部函数 `freeBlockInternal(blockId, tick, reason, mode = 'NORMAL')`（`reason ∈ FreeReason`；`mode` 供 IRQ1 延迟收尾传 `'DEFERRED_COMPLETE'`，其余默认 `'NORMAL'`）。固定前置顺序：① `const b = blocks.get(blockId); if (!b || b.freed) return false;`（内部清理幂等静默返回，不计 `invalidFreeCount`）；② `if (mode === 'NORMAL' && b.pendingExitReclaim) return false;`（已登记延迟回收的块幂等跳过，绝不重复加计数）；③ DMA 延迟分支：若 `mode === 'NORMAL'` 且 `b.dmaPinCount > 0`：先调用 `setSoleHolder(b, 'KERNEL:DEFERRED_RECLAIM')`（同步维护 `holderBlocks`），置 `b.pendingExitReclaim = true`，**立即从 `privateBlocks` 与 `stackBlockIds` 中 `delete(blockId)`**、加入内部 `deferredBlockIds: Set<number>`；**仅当 `b.mappingScope === 'PROCESS'` 时**才取 `handle = getProcessPageTable(b.ownerPidForMapping)` 执行 `handle.deferredMappingCount += 1`（共享块绝不动私有页表计数）；不发 `FREE` 事件、返回 `false`。④ 正常完成释放分支（`b.dmaPinCount === 0` 或 `mode === 'DEFERRED_COMPLETE'`）：先从原唯一持有者标签对应的 `holderBlocks` 集合中删除本 `blockId`（用当前 `b.handleHolders` 取键），再清空 `b.handleHolders`、`b.refCount = 0`、`b.freed = true`，并从 `privateBlocks`/`stackBlockIds` 删除；**同时无条件执行幂等清理 `deferredBlockIds.delete(blockId); b.pendingExitReclaim = false;`**（对从未延迟的普通块也安全幂等，保证延迟索引零残留）。随后：`isSlabSlot === true` 清槽 `slotBlocks[s]=0, liveSlots--`、`PTE.refCount--` 并调 `recycleIfPageEmpty`；`isSlabSlot === false` 调 `recycleFrameGroupBlock(b)` 解绑全部 `vpnBase..vpnBase+vpnCount-1` PTE/位图/反查表并按 `poolMode` 归还片源。⑤ 发一次 Monitor `FREE` 事件（携带本块 `reason`），且**仅当 `reason === 'SYS_FREE' || reason === 'TIMER_FREE'` 时 `blocksFreedCount++`**；只有外部用户 `sys_free` 传入已 `freed`/不存在块才计 `invalidFreeCount`。
  - KSE 退出：先从栈字段显式释放其内核栈块（`freeBlockInternal(kernelStackBlockId, tick, 'EXIT_RECLAIM')`），若 `userStackBlockId > 0` 同步释放其用户栈块，并从就绪/CPU 核移除；再取持有者反向索引快照 `Array.from(holderBlocks.get(本KSE标签) ?? [])`，**仅对满足 `isBusinessUserBlock(b)` 的块**逐个调用 `freeBlockInternal(blockId, tick, 'EXIT_RECLAIM')`（过滤掉任何栈块和内核锚点块；包含变量值已被覆盖但标签仍属本 KSE 的业务块；DMA 钉住块由内部入口自动转延迟回收）。
  - ULT 退出：释放其用户栈模拟块并从 `UltDispatcher` 移除（Fiber `userStackBlockId=0` 无独立栈块）；执行自身 `heldMutexIds` 孤儿锁检查后，取快照 `Array.from(holderBlocks.get(本UCB标签) ?? [])`，**仅对满足 `isBusinessUserBlock(b)` 的块**调用 `freeBlockInternal(blockId, tick, 'EXIT_RECLAIM')`——只回收用户业务句柄，绝不释放内核页缓存、Socket 内核缓冲、栈块或他人/队列持有块。
  - 进程退出钩子 `releaseProcessResources(pid)` 严格按固定顺序执行：① 释放该进程所有残余 KSE/UCB 的用户栈块与内核栈块（走 `freeBlockInternal`）；② 对 `Array.from(privateBlocks)` **快照**逐个检查：先取唯一持有者标签 `const t = b ? [...b.handleHolders][0] : '';`，若 `!b || b.freed || t.startsWith('QUEUE:') || !isBusinessUserBlock(b)` 则跳过，否则调用 `freeBlockInternal(blockId, tick, 'EXIT_RECLAIM')`（仍在队列驻留的私有块不因生产者退出误释放；`>0` 钉住块自动走幂等延迟分支、立即移出 `privateBlocks`）；③ **利用 `holderBlocks` 反向索引**收集所有以 `${pid}:` 为前缀的桶中满足 **`b.isShared === true && isBusinessUserBlock(b)`**（即业务共享用户块）的 `blockId` 集合快照，对其中的 `blockId` 逐个调用 `freeBlockInternal(blockId, tick, 'EXIT_RECLAIM')`（内核锚点块在 `'KERNEL:ANCHOR'` 桶且 `isKernelOwned=true`，双重保证绝不在此步被绕过索引释放）（`setSoleHolder`/`freeBlockInternal` 已同步维护 `holderBlocks`，迭代基于快照安全）——带 `'QUEUE:'` 前缀的队列标签绝不清理；④ 关闭 `fdTable` 所有 fd（调用 04 侧 `devices.ts` 的 fd 关闭流程，递减全局 `inodeOpenCount` 并按全局打开计数与脏页规则做锚点回收，04 先删缓存索引项再调 `memory.kernelFreeInternal` 释放块）；⑤ 只清理键前缀为 `${pid}:` 的进程内互斥锁（先按各子实体 `heldMutexIds` 记录孤儿锁与 `abnormalLockExitCount`，再清理 `mutexId` 以 `${pid}:` 为前缀的锁表项和信号量项，**绝不清除其它进程同名的锁**）；⑥ 取唯一 `handle = getProcessPageTable(pid)`：若 `handle.deferredMappingCount === 0 && handle.pageTable.size === 0 && handle.pfnToVpn.size === 0 && !handle.isDestroyed`，立即销毁私有页表/反查表并释放 `vpnBitmap`（置 `handle.isDestroyed = true`）；否则保留映射对象（`handle.isZombie = true`，仅表示“停止调度用户代码但保留映射”，**`pcb.state` 仍严格为 `'TERMINATED'`**），直到 IRQ1 完成最后一块延迟块解绑释放并满足同一销毁条件时由 `completeDeferredReclaim` 销毁。最后唤醒 JOIN 父进程。**`deferredMappingCount` 与 `isZombie` 唯一存于 `ProcessPageTableHandle`**，`PCB` 不再保存同名字段。

  **DMA 延迟块生命周期状态迁移表（实现与单测直接对照）**：

  | 状态阶段 | 触发动作 | 关键账本变化（全部幂等） |
  | --- | --- | --- |
  | 正常持有 | 用户/内部分配成功 | `!freed`、`pendingExitReclaim=false`、`handleHolders={holderTag}`、`privateBlocks` 含本块、私有 `deferredMappingCount` 不变 |
  | 首次转延迟 | 任一路径调 `freeBlockInternal` 且 `dmaPinCount > 0` | `setSoleHolder` 改持有者为 `'KERNEL:DEFERRED_RECLAIM'`（同步更新 `holderBlocks`）、置 `pendingExitReclaim=true`、**立即移出 `privateBlocks`**、加入 `deferredBlockIds`；仅 `mappingScope==='PROCESS'` 时 `handle.deferredMappingCount += 1`；进程已退出则 `handle.isZombie=true` |
  | 重复退出/清理钩子 | 再次调用 `freeBlockInternal` 或进程②步扫描 | 命中 `b.freed` 或 `b.pendingExitReclaim` 前置幂等返回，**计数不重复 +1、标签不变、不重复发 `FREE` 事件** |
  | IRQ1 解钉收尾 | `dmaPinCount` 减至 0 且 `pendingExitReclaim === true` | 调 `completeDeferredReclaim` → `freeBlockInternal(..., 'EXIT_RECLAIM', 'DEFERRED_COMPLETE')`：正常解槽/解组与 `poolMode` 片源归还（发一次 `EXIT_RECLAIM` 的 `FREE`，不计 `blocksFreedCount`），**统一执行 `deferredBlockIds.delete(blockId)` 与 `b.pendingExitReclaim = false`**；随后**仅当 `b.mappingScope === 'PROCESS'` 时**才在私有 handle 分支把 `handle.deferredMappingCount -= 1` 并检查销毁条件 `handle.isZombie && handle.deferredMappingCount === 0 && handle.pageTable.size === 0 && handle.pfnToVpn.size === 0 && !handle.isDestroyed`（纯共享延迟块不触碰已销毁的私有 handle） |
  - 用户私有块**只有用户主动 `sys_free`、世界层自然到期 `TIMER_FREE` 或所属进程退出时**才会被回收，绝不被路由器凭空释放（页片合并整理只“搬位置换页片”，不释放块的所有权）。

### 3.4 子系统二：多核 CPU 与调度算法（负责人 02；第 2 步外设队列与 IRQ 由 04 协同）

- 虚拟核数默认 **4 核**（界面可切 1/2/4/8）。
- 每推进 1 个全局 `tick` 的严格固定顺序：
  1. 定时器与世界计划到期检查（**严格按以下子顺序**：① 处理本 tick 到期的世界层自然释放桶 `naturalFreeByTick.get(tick)`（先释放腾片，避免同 tick 新批因缺片假 OOM）；② 触发 `emitTick === tick` 的 `BatchArrivalPlan` 计划批次，生成逻辑 MALLOC 任务并**立即发起首次 `sysAlloc`**；③ 处理 `nextAttemptTick === tick` 的世界层逻辑任务 OOM 重试与 `pendingSpawnQueue` 栈重试；④ 唤醒 `blockUntilTick == tick` 的常规阻塞任务）；
  2. 外设队列推进与中断处理（到期磁盘 I/O 产生 IRQ1、网络事件产生 IRQ2，唤醒阻塞 KSE 入就绪队列）；
  3. 每个虚拟 CPU 核执行调度与当前实体推进（按 3.2.3 节内核债务规则在同一时间片内先还债后跑用户指令；时间片耗尽或高优先级抢占时按 RR/PRIORITY 规则重排，切换给下一个要运行的 KSE 记 `kernelDebtTicks += 3`）。
- 可切换算法（本版只实现这两种并保证质量）：`RR`（时间片轮转，20 tick）与 `PRIORITY`（优先级抢占，0 最高，实时任务最高优先，同优先级内按 RR 轮转）。`MLFQ` 已按第 13.1 节砍单第 1 顺位**默认不实现**（界面调度下拉框只提供 `RR` 和 `PRIORITY`，不提供点了无效果的 MLFQ 选项；代码也不留半成品 MLFQ 分支）。

### 3.5 子系统三：系统调用总线、同步锁与 IPC（`sync_ipc.ts` 归 02，`syscall.ts` 与设备侧归 04）

| 系统调用 | 参数（无寿命字段） | 内核语义 | 给 Monitor 的可观测事件 |
| --- | --- | --- | --- |
| `sys_alloc` | `sizeBytes`, `isShared?=false` | 内核从当前 `LoadedInstr.siteTag` 生成 `allocSiteId = buildAllocSiteId(currentFunc, currentLoadedInstr.siteTag)`（即 `` `${currentFunc}@${siteTag}` ``）。`siteTag` 在原始静态程序装载时生成，`LOOP` 展开后的 `pc` 下标不参与站点键，见 7.2。栈块、内核页缓存块等内部通道块不走本业务画像入口；把 `{sizeBytes, isShared, allocSiteId, pid, kseId, tick}` 传内存子系统；成功则在进程页表为物理片建立/复用 `vpn → pfn` 映射，将块逻辑起始虚拟地址 `vaddr = vpn*4096 + slotByteOffset` 记入 `BlockRecord`，返回句柄 `blockId` 存入 `localVars`。**失败统一走固定 OOM 处理（见下方说明）** | `ALLOC`（blockId, sizeBytes, allocSiteId, pid, tick，无寿命） |
| `sys_free` | `handle`（`blockId`） | 按 3.5.2 合法释放判定式校验（另强制要求 `block.dmaPinCount === 0`；若块正处 DMA 钉住期则返回 `false` 并累加 `busyFreeCount`，不改动任何槽位/页表/计数状态）；**校验通过后立即释放该块全部所有权**（本模型为句柄所有权移交语义，`BlockRecord.refCount` 恒等于 `handleHolders.size` 且正常持有恒为 1，不做多持有者递减等待），04 侧 `syscall.ts` 调用公开接口 `memory.sysFree(actorPid, actorKseId, actorUtid, blockId, tick)`，其内部统一走 `freeBlockInternal(..., 'SYS_FREE')` 释放槽位并执行统一页表解绑：若 Slab 页 `liveSlots` 降为 0 则调 `recycleIfPageEmpty` 解绑整页并按 `poolMode` 归还（**G3 回本区 `privateFreePfns`、其余模式回公共 `FreePool`**）；Frame-Group 独占组块调 `recycleFrameGroupBlock` 同规则归还 | `FREE`（blockId, sizeBytes, allocTick, freeTick=tick, reason='SYS_FREE'） |
| `sys_open` / `sys_close` | `fileId` / `fd` | 维护当前进程 `fdTable` 与全局虚拟 inode 表 `inodeOpenCount`（全系统打开计数）：`sys_open` 建本进程 `FdEntry` 并 `inodeOpenCount++`；`sys_close` 关闭本进程 fd 并 `inodeOpenCount--`。**仅当全局 `inodeOpenCount` 归零**时由 04 侧页缓存管理器执行 `closeAnchor('INODE_CACHE', inodeId)`：`dirty=true` 的缓存页先简化同步写回虚拟磁盘（`dirty=false`），随后**先从 `pageCache` Map 删除索引项**、再调 `kernelFreeInternal` 解绑释放物理片（`kflushd` 刷脏的干净页仅在 fd 打开计数未归零时可被 LRU 回收） | `SYSCALL`（syscallName='sys_open'/'sys_close'）与 `FD_CHANGE`（fd 计数快照） |
| `sys_socket` | `op`, fd 参数, `nonBlock?=false` | 维护 socket 状态与连接/包队列；阻塞模式无数据时挂起 KSE（`NET_POLL`），非阻塞立即返回 EAGAIN（结果码 -11 写入 `lastSyscallResult` 和可选 `saveResultAs`，不挂起宿主，由解释器对非阻塞 EAGAIN 统一追加一次用户态 `YIELD`） | `SYSCALL`（syscallName='sys_socket', nonBlock）与 `FD_CHANGE`（监听/连接 fd 计数） |
| `sys_read` / `sys_write` | `fd`, `lengthBytes`, `pinUserBuf?=false`, `userBufHandle?=0` | 页缓存命中且状态为 `READY` 时直接返回；`nonBlock=true` 遇未命中或缓存仍在填充时直接返回 `EAGAIN`，不分配新缓存块、不提交磁盘 I/O；阻塞模式未命中才向内存子系统申请内核页缓存块（`isKernelOwned=true`，`channel='KERNEL_BUFFER'` 由 03 在内存层创建，`anchor` 关联 inode，4096B 走独占 1 片 Frame-Group，映射入 `kernelPageTable`），提交磁盘请求并阻塞至 IRQ1；若调用方显式传 `pinUserBuf=true` 且 `userBufHandle` 有效（模拟 DMA 直写用户缓冲区），则**强制按阻塞磁盘 I/O 处理（忽略 `nonBlock=true`）**，由 04（`syscall.ts`）调用 **`memory.pinBufferForDma(userBufHandle, tick)`** 完成钉页（内部校验 `!freed && channel==='BUSINESS'` 等合法性，`b.dmaPinCount += 1`；若 0→1 跳变且 `b.isSlabSlot === true` 则给所在 Slab 页 `page.pinnedSlotCount += 1`；Frame-Group 页不建 `SlabPageInfo`，只维护块级 `dmaPinCount` 且本就不参与 defrag，返回 `false` 时拒绝本次 pin）；磁盘请求项固定记录 `pinnedBufBlockId` 与钉住时物理页 `pinPfn`。**IRQ1 完成时 04 的 `devices.ts` 不直接改 `BlockRecord` 字段**，而是调用 **`memory.completeDmaIo(pinnedBufBlockId, pinPfn, tick)`**（03 内部做防御性解钉：仅当块存在、`!freed` 且 `dmaPinCount > 0` 才减，1→0 跳变且 `isSlabSlot` 时同步减对应页 `pinnedSlotCount`；随后若 `pendingExitReclaim === true` 立即执行内部 `completeDeferredReclaim` 完成槽/组解绑、`poolMode` 归还、清 `deferredBlockIds`/`pendingExitReclaim`、仅 `PROCESS` 分支减私有 `deferredMappingCount` 并检查统一销毁条件），调用完成后由 04 按队列项 `pid/kseId` 唤醒仍存活的阻塞 KSE（ULT 按恢复协议定位原 UCB） | `SYSCALL`（syscallName='sys_read'/'sys_write', nonBlock）及缓存块 `ALLOC`/`FREE` |
| `sys_lock` / `sys_unlock` | `mutexName`（脚本锁名字符串） | **进程内作用域互斥锁**：内部锁表键为 `${pid}:${mutexName}`（锁表记录见 `MutexRecord`），不同进程同名 `lock1` 绝不互相阻塞。加锁时若锁空闲（`ownerTag === null`）直接把调用者执行流标签写入 `ownerTag` 并加入其 `heldMutexIds`（结果码 0 写 `lastSyscallResult`）；若已被持有则入 `waitQueue`（存本 `execTag` 字符串）挂起当前执行实体（`blockReason='MUTEX_WAIT'`，记录 `waitingMutexId`，ULT 按 M:1 规则连带挂起宿主 KSE 并记 `blockedOnBehalfOfUtid = 本UCB.utid`）。`UNLOCK` 强制校验调用者标签 === `ownerTag`，非持有者拒绝并计 `invalidLockOpCount`；合法解锁先从自己 `heldMutexIds` 删除该锁：① 若 `waitQueue` 非空，弹出队首等待者 `w`（`execTag` 字符串，锁保持占用态不置空）：`ownerTag` 直接设为 `w`，把 `mutexId` 加入 `w` 对应执行流的 `heldMutexIds`，清其 `waitingMutexId = null`（**此处绝不清宿主 KSE 的 `blockedOnBehalfOfUtid`**），将 `w` 对应 `execContext.pendingOp.pendingResult` 写为 `0`，把 `w` 置 `READY`、`blockReason = null` 并唤醒（KSE 直接入 CPU 就绪队列；ULT 唤醒其宿主 KSE 置 `READY` 入就绪队列，由 `UltDispatcher` 凭保留的 `blockedOnBehalfOfUtid` 调度该 UCB 优先收尾）；② **仅当 `waitQueue` 为空时**才设 `ownerTag = null`、锁状态为 FREE | `SYSCALL`（syscallName='sys_lock'/'sys_unlock'） |
| `sys_sem_wait` / `sys_sem_post` | `semName` | **进程内作用域计数信号量**：内部键为 `${pid}:${semName}`，计数 `count` 初始为非负整数。`SEM_WAIT`：`count > 0` 则 `count -= 1` 立即成功（结果码 0）；`count === 0` 则入 `waitQueue`（存 `execTag`）挂起执行实体并令 `blockReason='SEM_WAIT'`（阻塞期间 `count` 保持 0；ULT 连带挂起宿主 KSE 并记 `blockedOnBehalfOfUtid`）。`SEM_POST` **直接移交许可**：若 `waitQueue` 非空，弹出 FIFO 队首等待者 `execTag`（记为 `w`），**`count` 保持不变（既不 +1 也不 -1）**，把 `w` 所属 `execContext.pendingOp.pendingResult` 写为 `0`、清其 `blockUntilTick = -1` 与 `blockReason = null`、置 `READY` 并唤醒（**宿主 `blockedOnBehalfOfUtid` 保留不动，留待恢复收尾末尾才清零**；ULT 唤醒宿主 KSE 置 `READY` 入就绪队列后由 `UltDispatcher` 投递到发起 UCB），恢复收尾不再减 `count`；仅当 `waitQueue` 为空时才执行 `count += 1`。进程退出只清理 `${pid}:` 前缀信号量项 | `SYSCALL`（syscallName='sys_sem_wait'/'sys_sem_post'） |
| `sys_queue_push` / `sys_queue_pop` | `queueName`, `handle` | **系统级全局命名 FIFO 队列**（队列名不带 pid，元素为 `blockId`）。**职责分工（与 `IMemoryManager` 一一对应）**：队列的元素数组 `queueBuffers: Map<string, number[]>` 归 **03 的 `MemoryManager`**（与 `setSoleHolder`、`holderBlocks` 和 `drainGlobalQueues` 同模块原子更新）；而阻塞等待者标签列表 `waitQueue: string[]`（存 `execTag`）与队列 `queueWaiters` 归 **02 的 `sync_ipc.ts`**（04 `syscall.ts` 经 `env.sync` 接口操作）。**`PUSH_Q`（04 `syscall.ts` 调 `memory.pushQueue(queueName, senderTag, blockId, tick)`，`senderTag` 传当前执行流标签）**：03 内部严格校验 `b` 存在且 `!freed`、`b.handleHolders.has(senderTag)`（**发送者必须真实持有该块，传别人句柄数字不得抢走**）、`b.channel === 'BUSINESS'`（栈块/内核缓冲禁入队）与 `b.dmaPinCount === 0`；`dmaPinCount > 0` 返回 `{ ok:false, reason:'BUSY' }` 并累加 `busyFreeCount`，其余违例返回 `{ ok:false, reason:'INVALID' }` 并累加 `invalidFreeCount`（失败时块不动、原持有者不变）。通过后 03 调 `setSoleHolder(b, 'QUEUE:'+queueName)`、把 `blockId` 追加到 03 的 `queueBuffers[queueName]` 尾部、经 `deps.emitMonitorEvent` 发 `QUEUE_TRANSFER`（`fromTag=senderTag, toTag='QUEUE:'+queueName`）并返回 `{ ok:true }`；随后 **04 侧 syscall 总线（调 02 `sync_ipc`）**把原发送者 `localVars` 对应变量置 0、写 `lastSyscallResult` 并按 3.5.1 协议唤醒该队列 `waitQueue` 队首 `execTag`（**只唤醒不替接收者弹块、不写接收者变量**）。入队失败时原变量**不清 0**（块还在发送者手里）、写 `lastSyscallResult` 错误码后推进 `pc`。**`POP_Q`（初始执行与恢复收尾分支统一调 `memory.popQueueForReceiver(queueName, receiverTag, receiverPid, tick)`）**：03 从 `queueBuffers[queueName]` 队首循环取候选：块不存在或 `freed` 的陈旧句柄丢弃继续取；若为非共享块且 `ownerPidForMapping !== receiverPid`，**移回 03 内 FIFO 队尾**（标签保持 `'QUEUE:'+queueName`）、03 内 `invalidFreeCount++`、返回 `{ status:'INCOMPATIBLE', blockId:0 }`（04 收到后写 `localVars[saveAs]=0` 与 `lastSyscallResult=0` 正常推进 `pc`，不改归属不死循环）；若取到合法块则 `setSoleHolder(b, receiverTag)`、发 `QUEUE_TRANSFER`（`fromTag='QUEUE:'+queueName, toTag=receiverTag`）并返回 `{ status:'OK', blockId }`（04 写 `localVars[saveAs]=blockId` 与 `lastSyscallResult=blockId` 推进 `pc`）；若扫描后 FIFO 为空则返回 `{ status:'EMPTY', blockId:0 }`。初始执行遇 `'EMPTY'` 时 04（`syscall.ts`）写入 `pendingOp`（`syscallName:'POP_Q'`、`saveResultAs=instr.saveAs`、`argSnapshot={ queueName }`）、把 `execTag` 经 02 `sync_ipc.ts` 入队列 `waitQueue` 尾部并挂起 `QUEUE_WAIT`（ULT 挂宿主记 `blockedOnBehalfOfUtid`）；恢复收尾遇 `'EMPTY'` 则保留 `pendingOp` 重新挂回 `waitQueue` 队尾继续等待（3.5.1 第 3 条）。句柄与 `refCount` 恒 1、`holderBlocks` 同步，`drainGlobalQueues` 释放 03 的 `queueBuffers` 全部剩余块 | `QUEUE_TRANSFER`（由 03 在 push/pop 成功换标签时发出）与 `SYSCALL` |
| `sys_fiber_yield` | — | 主动让出当前载体预算给同载体其它就绪 Fiber，不进内核切换计数与债务 | 内部计 `fiberSwitchCount` |

> **`waitQueue` 元素统一为 `execTag` 字符串**：互斥锁、信号量、全局命名队列的所有 `waitQueue` 数组元素一律存**执行流标签字符串 `execTag`**（KSE 为 `${pid}:${kseId}`、UCB 为 `${pid}:u${utid}`），**严禁在同一个 `waitQueue` 里混塞 `KSE` 与 `UCB` 对象引用**。下文表格与协议中的“等待者 `w`”均指 `execTag` 字符串，所有按 `w` 读写 `execContext`/唤醒的逻辑统一先调辅助函数 `resolveExecByTag(w: string)` 解析：若 `w` 为 UCB 标签（含 `:u` 段）返回 `{ kind: 'UCB', ucb, hostKse }`（同时确认 `hostKse.blockedOnBehalfOfUtid` 保持为该 `utid`），否则按 KSE 标签返回 `{ kind: 'KSE', kse }`。UCB 唤醒时同步把其宿主 KSE 置 `READY` 并入 CPU 就绪队列。

#### 3.5.1 阻塞系统调用恢复协议

`IO_READ`、阻塞 `SOCK`、`LOCK`、`SEM_WAIT` 和空队列 `POP_Q` 都遵循“发起一次、恢复收尾一次”协议。

1. **归属上下文唯一铁律**：谁发起脚本指令，状态与 `pendingOp` 就存在谁的 `ExecContext` 里——ULT/Fiber 只存 `UCB.execContext`，KSE（KLT/KTHREAD/LWP 载体/主执行流）只存 `KSE.execContext`。宿主 `KSE` 阻塞时**只保存自身 `state='BLOCKED'`、`blockReason` 和 `blockedOnBehalfOfUtid`，绝不把 UCB 的 `pendingOp` 复制到 `KSE.execContext.pendingOp`**。发起时在所属 `ExecContext` 上递增 `nextOpSeq`，把系统调用名、参数快照、`saveResultAs`、`resumePc = pc + 1` 写入 `ctx.pendingOp`（`kind='BLOCKING_SYSCALL'`），然后只提交一次外部副作用并进入 `BLOCKED`。阻塞前 `pc` 不推进。
2. **唤醒事件（只做就绪与结果投递，不弹队列、不提前清 ULT 定位字段）**：IRQ1、IRQ2、解锁、信号量 post 或队列 push 触发唤醒时，先定位发起者 `ExecContext`（ULT 场景用宿主上仍保留的 `blockedOnBehalfOfUtid` 找到对应 UCB 的 `ucb.execContext`；KSE 直接取 `kse.execContext`）：① 对结果投递类（`IO_READ`、阻塞 `SOCK`、`LOCK`、`SEM_WAIT`）在 `pendingOp?.kind === 'BLOCKING_SYSCALL'` 时把结果写入 **`ctx.pendingOp.pendingResult`**；对 `POP_Q` **保持 `pendingResult = null` 不写块句柄**。② 将目标执行流（KSE 或 UCB）置 `state = 'READY'`、`blockReason = null`、`blockUntilTick = -1`（KSE 唤醒直接加入 CPU 就绪队列；ULT 把宿主 KSE 也置 `READY`、清宿主 `blockUntilTick = -1` 并加入 CPU 就绪队列，**宿主 `blockedOnBehalfOfUtid` 原样保留**）。绝不再次调用原系统调用。
3. **恢复收尾拆两类处理（TS 窄化先取局部常量，防闭包/null 赋值丢收窄）**：执行流恢复获得预算后（ULT 由 `UltDispatcher` 在宿主 KSE 获得 CPU 预算时优先检查 `kse.blockedOnBehalfOfUtid !== null`，取该 `utid` 的 `ucb.execContext` 执行 `stepContext` pending 收尾分支），分支首行统一写：
   ```ts
   const op = ctx.pendingOp;
   if (!op || op.kind !== 'BLOCKING_SYSCALL') return; // 窄化后 op 为 BLOCKING_SYSCALL 变体且非 null
   const { pendingResult, saveResultAs, argSnapshot, resumePc } = op;
   ```
   后续逻辑只用上面的局部常量（绝不再引用 `ctx.pendingOp.xxx`），按两类分别处理：
   - **A. 结果投递类（`IO_READ` / `SOCK` / `LOCK` / `SEM_WAIT`）**：`const r = pendingResult ?? 0`（正常唤醒已由事件侧写入非空值，兜底 0 仅为防御），写 `ctx.lastSyscallResult = r`；若 `saveResultAs !== undefined` 则 `ctx.localVars.set(saveResultAs, r)`，随后执行下方统一收尾末尾。
   - **B. 现场消费类（`op.syscallName === 'POP_Q'`）**：**不使用 `pendingResult`**，现场先取结果常量 **`const res = memory.popQueueForReceiver(String(argSnapshot.queueName), 本执行流标签, 本执行流 pid, tick)`**（返回结构即 `IMemoryManager.popQueueForReceiver` 的返回类型签名）：
     - `res.status === 'OK'`（已移交合法块）或 `res.status === 'INCOMPATIBLE'`（跨进程非共享拒绝，块已被 03 移回 FIFO 队尾）：写入值 `const v = res.status === 'OK' ? res.blockId : 0;`，执行 `if (saveResultAs !== undefined) ctx.localVars.set(saveResultAs, v);` 并 `ctx.lastSyscallResult = v`，执行统一收尾末尾；
     - **`res.status === 'EMPTY'`（被其它消费者抢空）**：本次无消费副作用，**不推进 `pc`、不清 `ctx.pendingOp`、不清宿主 `blockedOnBehalfOfUtid`**，把该执行流的 `execTag` 重新经 02 `sync_ipc.ts` push 回该队列 `waitQueue` 尾部并置回 `state = 'BLOCKED'`、`blockReason = 'QUEUE_WAIT'`（ULT 同时把宿主 KSE 置回 `BLOCKED`、`blockReason = 'QUEUE_WAIT'`，保持 `blockedOnBehalfOfUtid = ucb.utid`），本次调度预算交还。
   - **统一收尾末尾（仅正常完成分支执行）**：执行 `ctx.pendingOp = null; ctx.pc = resumePc;`；若是 ULT 场景且不再阻塞，此刻（也是唯一一处）清宿主 `kse.blockedOnBehalfOfUtid = null`（宿主保持 `READY` 供 `UltDispatcher` 选下一个就绪 UCB）。
4. **ULT 定位字段唯一生命周期**：宿主 KSE 的 `blockedOnBehalfOfUtid` 在发起阻塞时写入（等于发起 UCB 的 `utid`）；此后经历唤醒事件、入就绪队列、等待被调度全过程**都保持该值不变**（`sys_unlock`、`sys_sem_post`、恢复协议第 2 条均不得提前清零）。只有第 3 条 UCB 的 `execContext` 真正完成恢复收尾时才在末尾清零一次；若 `POP_Q` 重新阻塞则保持不清。`POP_Q` 的 `saveAs` 变量名在发起时统一写入 `pendingOp.saveResultAs`（不另造字段）。
5. `LOCK` 与 `SEM_WAIT` 属结果投递类：解锁/post 侧已完成直接授予并写好 `pendingResult = 0`，恢复收尾只确认结果、写 `lastSyscallResult`、推进 `pc` 和清 `pendingOp`，绝不重新抢锁、绝不再减 `count`。`POP_Q` 属现场消费类：`PUSH_Q` 不替接收者消费，接收者收尾只现场弹出一次（被抢空则重新等待），绝不因写 `pendingResult` 出现空值覆盖或二次弹出。

该协议适用于 OOM 重试和 `SPAWN_*` 栈重试的扩展状态。任何阻塞调用都不得通过重新执行原微指令来恢复。

#### 3.5.2 `sys_free` 合法释放判定式（写死一句话，不模糊）

在 `BlockRecord` 中维护 `handleHolders: Set<string>`（当前合法持有该块句柄的执行流标签集合，格式 `${pid}:${kseId}` 或 `${pid}:u${utid}`）。**持有者计数铁律（写死，AI 不得写成多引用计数递减）**：任意 `!block.freed` 的块在任意时刻都恰好有 1 个持有者标签（创建时：业务用户块为 `{创建者执行流标签}`、内核页缓存/Socket 缓冲锚点块为 `{'KERNEL:ANCHOR'}`；队列驻留时为 `{'QUEUE:'+queueName}`；延迟回收等待解钉时为 `{'KERNEL:DEFERRED_RECLAIM'}`），因此 `BlockRecord.refCount` 严格恒等于 `handleHolders.size === 1`（没有 `REF_HOLDER` 复制指令，用户态不存在 `refCount=2`）。`PUSH_Q`/`POP_Q` 是**原子换标签的所有权移交**：不经历“先清空后添加”的中间空集状态，块在队列里时持有者是 `'QUEUE:'+queueName` 而非空集，所以**进程退出清理 `${pid}:` 标签绝不会误释放仍躺在队列里的块**。`sys_free` 通过下方判定式后**一次性将块置 `freed = true`、`handleHolders` 清空、`refCount = 0` 并立即释放槽位**。`deep` 自检强制断言：所有 `!freed` 块 `handleHolders.size === refCount === 1`，所有 `freed` 块 `handleHolders.size === refCount === 0`。页表项 `PTE.refCount` 是另一套概念（页内活槽数），两者在注释和代码命名上严格区分：

```text
释放合法 ⟺ (!block.freed) 且 (block.dmaPinCount === 0) 且 (
    (block.isKernelOwned 且 调用来自内核通道 kernelFreeInternal) 或
    (!block.isKernelOwned 且 (!block.isKernelStack 且 !stackBlockIds.has(block.blockId)) 且 (
        (block.isShared 且 block.handleHolders.has(调用者标签)) 或
        (!block.isShared 且 block.ownerPidForMapping === actorPid)
    ))
)
```
非法或忙拒绝释放（重复 free、释放不属于自己的非共享私有块、用户释放内核块或任何栈块〔内核栈与用户栈均在 `stackBlockIds` 保护内〕、释放 DMA 钉住中 `dmaPinCount > 0` 的块；栈块/内核块被用户 `sys_free` 计 `invalidFreeCount`）均返回 `false` 且**不改变任何页片/槽位/计数状态**；其中因 `dmaPinCount > 0` 拒绝的累计 `busyFreeCount`（权限/重复释放类拒绝累计 `invalidFreeCount`，单测分别覆盖）。**同进程共享堆语义说明**：`!isShared` 私有块判定只比对 `ownerPidForMapping === actorPid`，因此同进程内其它线程也可以合法释放该私有块（与 glibc 同进程共享 malloc 堆的真实语义一致），释放后原持有变量里的旧 `blockId` 再 `FREE` 会命中 `freed` 检查被拒绝且幂等不改状态。

#### 3.5.3 确定性 OOM 处理规范（跨策略一致、不消耗随机数）

所有策略统一在解释器 `MALLOC` 宏指令内执行固定容错序列（状态存于 `ExecContext.pendingOp`，睡眠醒来不丢参数）：
1. `MALLOC` 在 `pc` 处首次调用 `sys_alloc` 失败 → **不前进 `pc`**，写入 `ctx.pendingOp = { kind:'MALLOC_RETRY', sizeBytes, saveAs, isShared, retriesLeft: 3, resumePc: pc + 1 }`，并执行 **20 tick 用户级 `SLEEP`**（只挂起当前执行实体、不连带宿主其它 UCB、不消耗 `localRng`）；
2. 唤醒后 `stepContext` 检测到 `pendingOp.kind === 'MALLOC_RETRY'` 时，按 `pendingOp` 里的尺寸/变量名/shared 标志**在当前 `pc` 重新执行 `sys_alloc`**：若成功 → 结果 `blockId` 写入 `localVars[saveAs]`、`pendingOp = null`、`pc += 1`；若失败 → 扣减 `retriesLeft -= 1`，若 `retriesLeft > 0` 再睡 20 tick 循环；若 `retriesLeft === 0`（即首次失败 + 3 次重试共 4 次全部失败）→ **放弃本批申请**：`localVars[saveAs] = 0`（`0` 为统一无效句柄哨兵）、`pendingOp = null`、`pc += 1`，并调用 `host.reportMacroOomReject(sizeBytes)`（桥接调 03 的 `memory.recordMacroOomReject(sizeBytes)`，由 03 统一累加 `oomRejectCount` 并按 `sizeBytes <= 2048` 细分 `oomRejectSmall`/`oomRejectBig`；04 的解释器绝不直接改 03 指标字段）；
3. **计数口径唯一**：每次底层 `sys_alloc` 单次返回失败（包括后来重试成功的）只累加 `initialStarveCount` 及 `initialStarveSmall`/`initialStarveBig`，绝不累加 `oomRejectCount`；
4. 解释器执行 `TOUCH` 或 `FREE` 遇到句柄值 `0` 时按**确定性空操作（no-op）**处理（不报错崩溃、不消耗 `localRng`）；
4. 不同策略因为准入成功率不同导致后续 `free` 时间和存活块数不同，属于**策略干预的真实因果效应**；而随机数流、尺寸抽取序列与 OOM 重试节奏在所有策略间严格同规则。

### 3.6 子系统四：虚拟文件与外设 I/O 设备（负责人 04）

- 虚拟文件表：32~64 个 inode 记录（`inodeId, pathLabel, sizeBytes, inodeOpenCount`），虚拟磁盘 8192 个 4KB 块的状态数组。`inodeOpenCount` 为全系统跨进程打开引用总数。
- 页缓存索引表与 04/03 职责铁律（防跨模块缓存悬空句柄）：页缓存查找表 `pageCache: Map<string, { blockId, lastAccessTick, dirty }>`（键 `${inodeId}:${pageIdx}`）**由 04 的 `devices.ts` 唯一持有和维护**，03 的 `MemoryManager` **严禁直接遍历或删除 `pageCache` 项**。页缓存块大小固定 4096B，走 `isKernelOwned=true` 的独占 1 片 Frame-Group（映射建在 `kernelPageTable`，记录锚点 `INODE_CACHE`）。
  - **04 侧页缓存淘汰函数 `evictPageCacheEntries(entries, reason)` 是唯一的缓存淘汰执行点**：对每一项**必须先从 `pageCache` Map 删除索引项，再调用 `memory.kernelFreeInternal(blockId, tick, reason)`** 解绑 `kernelPageTable` 并释放物理页（或按 G3 规则还本区私有池）。任何回收路径（`closeAnchor` 或 LRU 救急）都走这一个函数，保证绝不存在“物理块已释放但 `pageCache` 里还留着旧 `blockId`”的缓存命中 UAF。
  - **`closeAnchor`（04 侧实现）**：仅在对应 inode 的全局 `inodeOpenCount` 归零时（或由 LRU 按块粒度触发）执行，回收前先将 `dirty=true` 页同步写回清脏，再调 `evictPageCacheEntries`。`closeAnchor` 与 03 的 `kernelFreeInternal` 内部均断言目标块 `isKernelOwned === true`，绝不释放用户私有块。
- 虚拟磁盘：FIFO 队列项结构统一为 `{ pid, kseId, finishTick, pinnedBufBlockId, pinPfn }`（删除旧冗余的 `pinnedBlockId` 字段，全系统只此一组钉页字段），延迟固定为 `24 + 6 * pages` tick（若场景指定上调 50% 则乘对应整数倍率）。到期产生 IRQ1，04 的 `devices.ts` 调用 `memory.completeDmaIo(pinnedBufBlockId, pinPfn, tick)`（03 内部完成防御性解钉、Slab 页 `pinnedSlotCount` 维护与 `pendingExitReclaim` 块的延迟回收收尾）并唤醒对应仍存活的阻塞 KSE。DMA 钉页状态一律由 `BlockRecord.dmaPinCount > 0` 派生。
- 虚拟网络：按种子预生成的连接/数据包/断开事件队列，到期产生 IRQ2 并唤醒 `ACCEPT`/`RECV` 阻塞实体；Socket 内核缓冲作为 `isKernelOwned` 块绑定 `SOCKET_BUF` 锚点，其 `socketBuf` 索引表同样由 04 维护，连接全局关闭时先删索引项再走统一释放，绝不触碰用户块。

### 3.7 子系统四之扩展：标准页式虚拟内存、MMU 翻译与句柄间接寻址（负责人 03，修正后权威定义）

> 本节严格遵循真实硬件 MMU 的页表语义，纠正早期版本中在页表项放自定义 `byteOffsetInPage` 的不准确设计。

1. **页片与标准页表**：页片固定 `PAGE_SIZE = 4096` 字节，PFN ∈ `0..4095`。页表项 `PageTableEntry` 为 `{ vpn, pfn, refCount, zoneTag }`（其中 `refCount`/`zoneTag` 是软件内核账本统计字段），**地址翻译只读取 `vpn → pfn` 映射与 `VA` 页内偏移**，严格使用标准 MMU 公式：

   ```text
   虚拟地址 VA（整数）：
   vpn  = Math.floor(VA / 4096)      // 统一用整数除法取整，不用 >>> 位移（避免 JS 32 位截断歧义）
   off  = VA % 4096                  // 页内偏移，0..4095
   PA   = PTE[vpn].pfn * 4096 + off  // PTE 中绝不存偏移，页内偏移只来自 VA 低 12 位！
   ```
2. **一块一页表视图映射（无页别名）**：同一进程 `P` 的 `pageTable` 中，一个物理页片 `pfn` **最多映射到一个 `vpn`**（由 `pfnToVpn` 反查表保证）。一个物理页片内的不同槽位（如 4 个 1024B 槽）属于**同一个 `vpn` 下的不同字节偏移区间**：槽 `s` 的虚拟地址是 `vaddr = vpn * 4096 + s * slotSize`，那么 `vaddr % 4096 = s * slotSize`，代入标准 MMU 公式精确得到 `PA = pfn*4096 + s*slotSize`——与真实 Linux 一个堆页内放多个 `malloc` 小指针的原理完全一致，无页别名、不串槽。
3. **中大对象连续虚拟地址**：`sizeBytes > 2048` 走独占整片组时，领 `npages = ceil(sizeBytes/4096)` 个物理页片 `pfns[]`，在对应映射表的 `vpn` 占用位图中从低到高查找**最低一段连续 `npages` 个均未占用的 `vpn` 区间**（`vpnBase ... vpnBase+npages-1`，位图扫描快速且完全确定；块释放解绑时全部 `vpn` 归还位图复用，号段永不耗尽），`vaddr = vpnBase * 4096`（页对齐），`PTE[vpnBase+i].pfn = pfns[i]`。跨页访问第 `i` 个字节时设 `X = vaddr + i`，`PA = PTE[Math.floor(X/4096)].pfn*4096 + (X % 4096)`，物理片虽离散但虚拟字节流连续。
4. **内核对象句柄间接寻址（坦诚公开的机制选择）**：
   - 模拟任务微指令中的变量 `localVars` 存的是**内核块句柄 `blockId`**（就像文件描述符 fd 或托管运行时对象句柄），而不是裸虚拟地址整数；
   - 内核块句柄表（`BlockRecord` 集合）保存该块当前的 `vaddr` 与 `pfns`；
   - 当内存子系统执行非共享半满页的**槽位合并腾空（Slot Compaction）**把某块从 `(oldPfn, oldSlot)` 搬到 `(newPfn, newSlot)` 时：因为目标页 `newPfn` 非空且属于同一 `ownerPid`，本进程页表中必然已有映射 `newPfn` 的 `vpn_new`（通过 `pfnToVpn.get(newPfn)` 取到），内核只需更新块句柄记录中的 `vaddr = vpn_new*4096 + newSlot*slotSize` 和 `pfns = [newPfn]`——**句柄 `blockId` 不变，任务下次凭句柄访问时通过 MMU 标准公式解析到新物理槽，绝不访问旧位置**。
   - **明确承认**：子页槽位搬移改变的是块记录的逻辑 `vaddr`（页内偏移或映射页变化），依靠**句柄间接寻址**对任务透明；如果是**独占整片组页迁移**（只搬整页，槽内字节偏移不变），则只改 `PTE[vpn].pfn = newPfn`，连逻辑 `vaddr` 都不变。答辩与文档中绝不把“靠句柄更新偏移”说成“裸指针虚拟地址不变”。
5. **页归属与可搬移性约束（简化跨进程问题）**：
   - 非共享私有 Slab 页（`isShared=false` 且 `!isKernelOwned` 的槽）一个页片**只装同一个进程 `ownerPid` 的对象**；
   - 共享对象 Slab 页（`ownerPid = -1` 标记共享页）只装 `isShared=true` 的块，映射统一登记在全局共享页表 `kernelSharedPageTable`（见第 6 条），且**不参与槽位合并腾空**（只靠所有权移交后释放或持有者清空自然腾空整片解绑并按 `poolMode` 归还：G3 回私有池、其余回公共 `FreePool`），避免跨多进程私有页表改写复杂度；
6. **三类映射表与 `vpn` 号段严格隔离（彻底定死共享块/内核块查哪张表）**：系统中共有三张互不重叠的映射表，`BlockRecord` 用字段 `mappingScope` 显式指明本块查哪张表，任何块只登记在一张表中：
   - `mappingScope === 'PROCESS'`（普通非共享用户块、`isShared=false` 的用户栈块）：映射建在**所属进程 `pcb.pageTable` 与 `pcb.pfnToVpn`**（私有 `vpn` 号段 `1..399999`，单页槽映射取当前最小未占用 `vpn`，多页独占组取最低连续 `npages` 空闲 `vpn` 段；`recycleIfPageEmpty` 解绑时把 `vpn` 归还该进程 `vpn` 占用位图供复用，进程内 `pfn` 由 `pfnToVpn` 保证唯一映射无别名）。标准 MMU 寻址查该进程这张表。
   - `mappingScope === 'KERNEL_SHARED'`（**所有 `isShared === true` 的共享块**：既含共享 Slab 页里的槽对象，也含共享大对象独占片组）：映射统一建在**全局唯一共享映射表 `kernelSharedPageTable: Map<vpn, PageTableEntry>` 与全局反查表 `shmPfnToVpn: Map<pfn, number>`**，`vpn` 从**专用共享号段 `SHM_VPN_BASE = 700_000` 起按最低连续可用号分配、解绑归还位图复用**（号段固定 `700_000..999_999`，同时保证 `vaddr < 1_000_000*4096 < 2^32`，即便误用 `VA >>> 12` 也不会发生 32 位溢出截断，与任何私有段/内核段绝不重叠），共享页本身 `b.vaddr` 终身不搬移不变。因此无论句柄在同进程线程间还是跨进程队列移交，接收方凭句柄解析 `b.vaddr` 时都查这同一张全局共享页表，不存在“创建者 A 的页表里 `vpn` 在 B 进程里冲突或不存在”的问题。这是本模拟对全局共享内存映射的简化建模，已在文档坦诚声明。
   - `mappingScope === 'KERNEL'`（内核页缓存块、Socket 内核缓冲块以及全部 `isKernelStack=true` 的内核栈块，均为独占整片组）：映射统一建在**全局内核页表 `kernelPageTable` 与 `kernelPfnToVpn`**，`vpn` 号段固定 `400_000..699_999`（同样用占用位图按最低连续可用段分配、解绑归还复用；小于 `1_048_576` 保证 `VA < 2^32`）。KSE 或进程退出释放这些块时从这两张全局表解绑并归还 `vpn`，不会污染用户进程 `pageTable`。
   - **全局无重复映射不变量**：同一物理页片 `pfn` 在这三张映射表中**合计最多被映射到一个 `vpn`**（独占整片组块 `npages` 片各有一个 `vpn`；共享 Slab 页内多个槽共享同一个共享 `vpn`）。`deep` 自检遍历三张表收集 `pfn` 集合，断言无跨表重复、无表内一对多，且 **`FreePool` 中的任何空闲 `pfn` 在三张表中均无任何映射项**。
   - **OS 概念诚实注脚（答辩防追问）**：真实 Linux SLUB 同一 `kmem_cache` 的物理页可以跨进程映射共享；本模拟为简化“槽位搬移只改一张进程页表 + 不跨进程改 PTE”的工程安全性，显式约定**非共享私有 Slab 页绑定单一 `ownerPid`**，因此**异寿命页内混住（如 S2、S4 初期的混住实验）必须发生在同一个进程地址空间的不同线程/不同 `allocSiteId` 之间**（类似 glibc 同一 malloc arena 内多线程共享堆页，详见 7.4 场景 fixture）。所有划分 `zones` 的策略与非分区对照组 G1/G2/G6 都遵守同一条 `ownerPid` 纯度规则。
   - **MMU 翻译路径诚实注脚**：真实硬件用户态访存只查当前进程页表（CR3）。本模拟中任务变量持有的是句柄 `blockId`，每次 `TOUCH` 等访问由内核句柄通道按 `BlockRecord.mappingScope` 选择对应映射表、用上述标准 `PA` 公式完成翻译；`kernelSharedPageTable` 相当于内核对所有进程统一提供的一块共享映射窗口服务，而非宣称硬件 CR3 会自动查多张表。答辩主动说明这一点。

### 3.8 子系统六：寿命感知与页片池内存管理分工（统一由 03 闭环负责，01/02/04 经接口协作）

- **03（内存底座 + 感知策略，同一负责人闭环）**：负责 4096 物理页片状态表与 `owner[]`、`FreePool`、动态标签区数组 `zones[K]`、槽位位图、标准页表与反查、合并腾空 `defrag.ts`、`memory/metrics.ts` 与 `verifyInvariants('fast'|'deep')`；同时负责 `LifecycleMonitor`、`ProfileStore`、`LifecycleInferencer`、`SubjectiveRouter`、策略预设与 K=2/3/5 配置（原旧 B 内存职责与旧 C 策略职责合并到同一目录责任人）。对外仅暴露 `IMemoryManager` 与 `IPolicyEngine` 两个门面接口。
- **01（契约与总装）**：`kernel.ts` 只负责组装 `MemoryDeps`、注入 `decideAllocation` 与 `reclaimCleanPageCache` 回调，并把 `emitMonitorEvent` 绑定为单路分发（进 `policyEngine.onKernelEvent` 一次 + 推 UI 事件缓冲一次）；01 不跨目录修改 03 内部文件，也不替 03 写选区或分配规则。
- **02（进程线程与调度）**：通过 `IMemoryManager` 申请/释放栈片与业务块，通过 `sync_ipc.ts` 管理锁、信号量与 `queueWaiters`；不直接遍历或删除 03 的 `queueBuffers`/`holderBlocks`。
- **04（syscall、设备与解释器/场景）**：`interpreter.ts`、`templates.ts`、`scenarios.ts` 归 **04**（原旧 C 的这部分职责已移交 04）。解释器只依赖 `types.ts` 的 `ExecHost`；`MALLOC` 宏全败经 `host.reportMacroOomReject` 桥接调 03 的 `memory.recordMacroOomReject` 记账；04 的 `devices.ts` 页缓存索引先删表再调 `kernelFreeInternal`，DMA 钉页/IRQ1 只调 `pinBufferForDma`/`completeDmaIo`。

---

## 4. 内存组织模型：对向共享双栈的计数层推广——零预留共享页片池与寿命标签区

> 本章实现团队提出的双栈动态增减设想。我们先明确术语与严格成立的数学等价层，再明确**主动放宽了哪两条结构假设**，最后给出精确到代码断言的模型规则。这套写法经得起数据结构和 OS 两类评委追问。

### 4.0 术语前提与设计共识原话

- **术语前提**：本方案讨论的“双栈”是指数据结构教材中的**对向共享双栈（相向双栈，two stacks in one array：两个栈底分居数组两端、栈顶相向生长、中间共享剩余空间、栈顶相遇即满）**，**不是**同一个序列左右两端都能 push/pop 的双端队列（Deque）。

> **模型设计共识（团队复述确认原话）**：
> “假设三个区域初始均为 0（即全是共享/自由内存），只划定存放界限；若申请了一块内存且该任务是长寿的，就从共享自由内存中划一块归入长寿区域的存放界限内（寿命标签归区），长寿区域占用内存 +1、共享自由内存 -1，快区、普通区申请时同样如此；当区域内对象释放至整片腾空时，该页片退出区域界限归还共享自由内存，区域占用 -1，区域全空即缩回 0。”

这里的“存放界限”精确含义是**逻辑归属界限（`owner[pfn] = zoneId` 的页框归属标签）**，而非一条连续物理地址上的左右切分线；界面上的“动态份额伸缩条”是各归属片数标量的几何可视化投影。

### 4.1 严格成立的层：容量计数状态机同构与两条主动放宽的结构假设

#### 1. 对向共享双栈的纯计数状态机

设双栈所在总容量为 `M`，左栈深 `top1`、右栈深 `top2`、中间公共余量 `g`，状态可完全投影到三个非负整数 `(top1, top2, g)`：

```text
不变式：top1 + top2 + g = M，且 top1 ≥ 0, top2 ≥ 0, g ≥ 0
状态转移（只记动作标签，不记弹出的具体数据值）：
  push_1：当且仅当 g > 0     → (top1 + 1, top2, g - 1)
  pop_1 ：当且仅当 top1 > 0  → (top1 - 1, top2, g + 1)
  push_2：当且仅当 g > 0     → (top1, top2 + 1, g - 1)
  pop_2 ：当且仅当 top2 > 0  → (top1, top2 - 1, g + 1)
```

#### 2. 页片池在“页框片数”计数域上的严格对应（守恒式 + 可达状态集 + 扩张守卫）

把本方案每个标签区名下拥有的物理页框片数记为整数标量 **`n_z = |Owned_z|`**，公共空闲片池片数记为 **`f = |FreePool.size|`**。在后文不变量 I1~I3 保证下：

```text
守恒式：Σ_z n_z + f = M（= 4096），且每个 n_z ≥ 0，f ≥ 0
页框粒度的 grow_z（从公共池领 1 片归入该区）：当且仅当 f > 0 → n_z 变为 n_z + 1，f 变为 f - 1
页框粒度的 shrink_z（该区某页腾空归还公共池）：当且仅当 n_z > 0 → n_z 变为 n_z - 1，f 变为 f + 1
```

- **为什么 `shrink` 的前置条件恰好是 `n_z > 0`？** 因为 I2 保证该区名下每个页片都有 `liveObjects ≥ 1`，所以只有该区名下有页（`n_z > 0`）时才可能发生“某页腾空退出归属”（`n_z - 1`）；区若为空（`n_z = 0`）不可能再 shrink——与 `pop` 要求 `top_z > 0` 的守卫条件完全一致！
- **严格成立的数学对应（三条全部成立）**：
  1. **守恒不变式与非负边界完全相同**：两边任意时刻都满足 `Σ 各项占用 + 公共余量 = M`，且每个分量均为非负整数；
  2. **从全零初始态出发的可达片数计数向量集合完全相同**：两边可达计数向量集合都恰好等于非负整数单纯形格点集 `S = { (x_1, …, x_K, f) ∈ Z_{≥0}^{K+1} : Σ x_i + f = M }`（页片池可通过向某区页片放入对象直至凑满新整页构造任意 `n_z` 增量，可达计数域无遗漏）；
  3. **扩张动作 `grow_z ↔ push_z` 的守卫与整数更新公式严格一致**：两者都在且仅在 `f > 0`（栈侧 `g > 0`）时可扩张，结果都是 `n_z + 1, f - 1`。
- **不宣称完整 LTS 转移关系严格同构（严谨边界声明）**：双栈的 `pop_z` 在 `top_z > 0` 时**由控制器主动随时可执行**；而页片池的 `shrink_z` 是**由用户释放恰好清空一整页触发的事件驱动回缩**——`n_z > 0` 只是能发生回缩的**必要非充分条件**（该区名下所有页都接近满员、没有释放事件清空任何一页时，控制器不能凭空执行一次整页回缩）。把 `shrink_z` 简单写成守卫 `n_z > 0` 的主动动作会夸大转移自由度。
  - **准确结论**：页片池与对向共享双栈在**容量计数域（守恒不变式、非负边界、可达状态集）与扩张（push/grow）语义上严格对应**；回缩（pop/shrink）虽共享非负下界约束，但其触发机制由“主动栈顶 LIFO 弹出”放宽为“整片腾空事件驱动”（与下文放宽 LIFO 结构假设一脉相承）。
  - 当 `K > 2` 时，这是把“2 个对向共享栈的计数守恒模型”自然推广为“**K 个标签区共享同一公共余量 `f` 的多方零配额容量模型**”。

#### 3. 两条主动放宽的结构假设（坦诚声明，绝不吹“100% 保留”）

本方案保留的是**对向共享双栈在容量计数治理上的全部性质（零静态配额、空则计数为 0、公共余量此消彼长、总量守恒、余量耗尽不可扩张）**，同时为了适应真实 MMU 分页与通用内存的乱序释放，**主动放宽（放弃）了两条结构假设**：

1. **放宽“连续区间布局”**：双栈里每个栈占一段连续下标前缀 `{0..top-1}`，栈顶是一个整数偏移位置；页片池里 `Owned_z` 是一个**无序离散的物理页框集合**（如 `{5, 87, 302}`），没有连续物理地界，也没有一个单一整数 `top` 物理指针——栈深计数对应的是集合**基数 `|Owned_z|`**，不是几何边界坐标。
2. **放宽“LIFO 栈顶纪律”**：双栈只能从栈顶后进先出弹元素；页片池里**任何一片只要对象全部释放就随时退出 `Owned_z`**（哪怕它是最老的一页），本质是按归属池（pool ownership）的乱序回缩，不保持 LIFO。放弃 LIFO 是通用内存语义的必然要求（用户 `free` 顺序不受 OS 控制，死守 LIFO 会导致已释放内存被下方的活块压死无法归还）。

> **答辩标准金句**：“在数据结构操作上它不是严格意义的栈，因为我们主动放弃了连续区间与 LIFO 栈顶纪律（回缩改为整片腾空事件驱动）；在容量守恒不变式、可达计数状态集合与公共余量扩张守卫上，它与对向共享双栈严格对应，并直接推广到 K 个动态标签区共享同一余量的多方模型。”

#### 4. 为什么不用“一条连续物理地址杆上推 K 段边界”的字面多栈

在 `K > 2` 时把 K 个条形区域排在一条连续物理地址带上推边界，会遭遇：① **中间区挡路**（两端区域借中间隔着的区的公共空隙必须推中间区整体滑移，中间区一旦有 `dmaPinCount > 0` 不可搬块或推挤链顶到锚点就结构性卡死，K 越大越严重）；② **强制物理搬移成本**（推边界就要搬数据改页表耗 CPU）；③ **偏离真实物理内存 MMU 分页机制**（真实硬件 MMU 与 Linux `struct page` 页框管理、伙伴系统都是以 4KB 离散物理页框为单位映射，不把整根内存条当栈推）。片池模型在计数层保留双栈、在空间组织上采用真实分页页片，是扬长避短。

#### 5. 严格对应表（逐行消除粒度与边界歧义）

> 先定死单位：**对应表中的“一格 / 一个栈元素”严格指 1 个 4KB 物理页框的归属名额（计数 `n_z` 的 1 个单位），不是一次用户 `sys_alloc` 小对象。**

| 对向共享双栈概念 | 本方案页片池模型中的严格对应关系 |
| --- | --- |
| 总容量固定的共享空间（`M` 格） | 总容量固定的物理页框池（`M = 4096` 片 × 4KB = 16MB） |
| 左/右栈的栈深 `top1`、`top2`（整数标量） | 各标签区当前拥有的物理页框片数 **`n_z = \|Owned_z\|`**（整数标量） |
| 某栈当前占据的元素序列（连续前缀） | 该区当前名下非空页框集合 `Owned_z`（离散 PFN 子集、无序、非连续区间） |
| 栈顶指针在数组里的几何位置 | 逻辑归属标签 `owner[pfn] = zoneId`（UI 份额伸缩条显示为随 `n_z` 移动的视觉分界） |
| 中间公共余量 `g`（两栈顶之间的连续段） | 公共空闲片池 `FreePool`（离散 PFN 集合，`f = \|FreePool\|`，满足 `Σ n_z + f = M`） |
| 空栈深度 `top_z = 0`，不占元素格 | **`n_z = 0`**（由不变量 I2 保证与 `Owned_z = ∅` 严格等价） |
| `push_z` 一格（仅受 `g > 0` 限制） | **页框归属增长**：该区从 `FreePool` 领用 1 片页框 → `n_z + 1, f - 1`（仅在 `f > 0` 时可行） |
| `pop_z` 一格（仅受 `top_z > 0` 限制） | **页框归属回缩**：该区某片页框内所有存活对象释放完、整片腾空退出该区并归还 `FreePool` → `n_z - 1, f + 1`（**非 LIFO**，任意页腾空即退） |
| `g = 0`（栈顶相遇，栈容量满） | **`f = 0`**：所有区**均无法再向公共池领新页（`n_z` 被钉死不能增长）**；但已有页内剩余空槽仍可继续分配给对象，直至页内空隙也无法利用且经回收/整理仍腾不出整片归还 `FreePool` 时才返回 OOM |

> **两层分配粒度分离说明（消除 `sys_alloc` 与 push 混淆）**：
> - **页框层（栈深计数层）**：从 `FreePool` 领新片归区 = 计数 `grow`（`n_z` +1）；某片完全腾空离区 = 计数 `shrink`（`n_z` -1）。
> - **页内槽位层（非栈操作）**：一次小对象 `sys_alloc` 放进已有页片的空槽（页内 `liveSlots` +1）或释放其中 1 个槽（页内 `liveSlots` -1，但未归零），**只改变页内占用密度，不改变该区的页框片数 `n_z`，也不改变 `f`**，因此不触发计数层的 `grow/shrink` 转移。

### 4.2 核心不变量与自检机制

> **`owner` 编码唯一铁律（防数字下标与字符串 `ZoneId` 混用）**：`owner` 全局固定为 **`Int16Array`（长度 4096）**，只存整数：`0..K-1` = 寿命区在 `zones` 数组中的下标；`-1` = 公共 `FreePool`；`-2` = 全局混放占用（仅 G1/G2/G6）。`ownerId` 字符串（`'Z_FAST'` 等）只出现在 `ZoneConfig.id`、`SlabPageInfo.ownerZone`、`BlockRecord.zoneId` 和 `PageTableEntry.zoneTag` 中。`zone.ts` 提供唯一转换函数 `zoneIndexToId(idx: number): ZoneId` 与 `zoneIdToIndex(id: ZoneId): number`，任何代码严禁写 `owner[pfn] === zoneId` 这种数字与字符串比较。

主方案 G4 与分区消融策略 A1–A5（零预留公共 FreePool 模式）在任意时刻必须满足以下 4 条不变量（对照组 G3 固定私有配额模式**豁免 I2**，按本段后给出的专属不变量 `I1-G3` 校验；G1/G2/G6 无寿命区全局混放基线的 `owner = -2` 模式见本段后补充说明）：

```text
I1（页片计数守恒）：FreePool.size + Σ_z zones[z].ownedPfns.size === 4096
I2（零私囤/空区严格为零）：对每个标签区 z 和每个 pfn ∈ ownedPfns(z)，该页片的存活对象槽数 liveObjects(pfn) ≥ 1。
                        （任何内部全空的页片绝不留任在区名下，必须已归还 FreePool；因此若某区无任何存活对象，其 ownedPfns.size 严格为 0！）
I3（归属唯一互斥，分区共享池模式）：owner[pfn] === -1 当且仅当 pfn ∈ FreePool；否则 pfn ∈ 某区 ownedPfns 且 owner[pfn] === zoneIdToIndex(该区 zoneId)（整数索引）。所有非空 Slab 页页内块的 pageKind 与 SlabPageInfo.pageKind 一致。
I4（标准 MMU 页表、引用计数与字节区间一致）：
   ① 对每个存活块 b 的每个字节偏移 i（0 ≤ i < b.sizeBytes），设 VA = b.vaddr + i，在其 mappingScope 对应的映射表中
      PTE[floor(VA/4096)] 存在，且翻译所得物理地址 PA = PTE[Math.floor(VA/4096)].pfn * 4096 + (VA % 4096) 恰好落在 b 记录的物理片/槽字节范围内；
   ② 同一地址空间（同一映射表）内不同存活块的虚拟字节区间 [vaddr, vaddr + sizeBytes) 两两不相交（无串槽），映射到物理页上的有效字节区间也两两不相交；
   ③ 对任意存在映射表的物理页片 pfn，PTE[vpn].refCount 严格等于该页片当前存活块数（多槽 Slab 页恒等于 SlabPageInfo.liveSlots；
      独占整片组每片恒为 1，且非空即 ≥1）；任何释放槽/搬出槽只把 refCount 减 1，只有减到 0 且页 liveSlots === 0 才删除该 vpn 的映射项；
   ④ 同一物理片 pfn 在 PROCESS（所有进程私有表合计）、KERNEL_SHARED、KERNEL 三张映射表中合计最多被映射到一个 vpn（无跨进程/跨表幽灵映射），
      且 FreePool 中任何空闲 pfn 在所有映射表中均无任何 PTE 项。
   ⑤ 块句柄与 DMA 钉页计数一致性：所有未释放块（!b.freed）均满足 handleHolders.size === b.refCount === 1（唯一持有标签属四类之一：执行流标签 `${pid}:${kseId}`/`${pid}:u${utid}`、'QUEUE:'+queueName 队列标签、'KERNEL:DEFERRED_RECLAIM' 延迟回收标签、或 'KERNEL:ANCHOR' 内核锚点标签），已释放块（b.freed）满足 handleHolders.size === b.refCount === 0；所有块 dmaPinCount ≥ 0；每个 Slab 页 pinnedSlotCount 严格等于页内 dmaPinCount > 0 的存活槽位数。
```

- **`G3_FQ` 固定配额私有池专属不变量（G3 初始化即将 4096 片全分入各区私有池，公共 `FreePool` 恒为 0，区名下允许保有私有空闲片，故 G3 明确豁免 I2）**：
  - `owner[pfn]` 对 G3 恒为所属私有寿命区的数组索引 `0..K-1`（无论该区私有空闲片还是非空页均归本区私有池），各区私有池集合互斥且并集为全部 4096 片；`zones[z].ownedPfns` 仅收集该区**非空页**，各区另维护 `privateFreePfns(z)` 记录该区私有空闲片集合。
  - **`I1-G3`（私有配额守恒，栈借用原池借还原池）**：对每区 z，`|privateFreePfns(z)| + |ownedPfns(z)| + |infrastructureInUsePfns(z)| === quota_z`（K=3 为 1365/1366/1365），且这三个集合**两两互斥**；各区全部成员合并恰好覆盖 `owner[pfn] === zIndex` 的全部页片，`owner[pfn]` 在 G3 全生命周期从不改变，公共 `FreePool.size === 0`（**彻底删除 `infrastructureFreePfns` 中转集合，不存在该字段**）。**业务分配**只能消耗 `privateFreePfns(targetZone)` 或在 `ownedPfns(targetZone)` 已有业务未满页内填槽，绝不跨区借用其它区私有片做业务分配。**基础设施栈通道**（`USER_STACK`/`KERNEL_STACK`）在 G3 下从全部区的 `privateFreePfns` **并集**中取当前最小的 `npages` 个 PFN（已全部借出的片不在 `privateFreePfns` 中，自然跳过；总借出片不足 `npages` 时本次栈分配失败，交 `pendingSpawnQueue`/`SPAWN_STACK_RETRY` 固定重试）：逐片从它所在来源区 `privateFreePfns(originZone)` 移除、加入 `infrastructureInUsePfns(originZone)`，并设全局 `infraOriginZone[pfn] = originZoneIndex`（长度 4096 的 `Int16Array`，初始 -1）。由于 Frame-Group 离散物理片独立映射到连续 `vpn` 段，同一栈块各片允许来自不同来源区，每片独立记自己的 `infraOriginZone[pfn]`；栈组释放时逐片按 `infraOriginZone[pfn]` **原路归还 `privateFreePfns[infraOriginZone[pfn]]`**、从对应 `infrastructureInUsePfns` 移除并复位 `infraOriginZone[pfn] = -1`，绝不进入公共 `FreePool`，全程 `owner[pfn]` 不变。注意：G3 栈页不放入 `ownedPfns(z)`，也不创建 `SlabPageInfo`（属 Frame-Group 独占组）。
  - **`I2-G3`（区非空页纯度）**：`ownedPfns(z)` 内每页 `liveObjects >= 1`；页 `liveSlots` 归 0 时**立即解绑该页的进程私有 `PTE`/`pfnToVpn` 映射并销毁槽位结构**，但该物理片**不退公共 `FreePool`**，而是从 `ownedPfns(z)` 移入 `privateFreePfns(z)` 留在本区私有池（下次本区领新片时重新绑定新槽位结构与新 `vpn`）。I3（按上述 G3 `owner` 编码理解）与 I4（页表映射、区间无重叠与句柄/DMA 计数一致性）对 G3 同样强制成立。
  - `verifyInvariants('fast'|'deep')` 按当前策略模式自动选择 `G4/A*`（I1~I4）、`G3`（I1-G3/I2-G3/I3/I4）或 `G1/G2/G6`（`owner=-2` 通用守恒 + 空页即解绑还池）三套校验分支，互不误报。

- **`owner = -2` 全局混放占用模式（仅无寿命区对照组 `G1_FF`、`G2_BF`、`G6_SITE_ONLY`）**：
  - 这三组是**传统不分寿命区的对照基线**，不划分寿命区，因此计数层的双栈寿命区守恒 `Σ_z n_z + f` 只描述寿命分区策略（G3/G4/A*）；G1/G2/G6 下所有从 `FreePool` 领出的占用片（无论用户 Slab 页、大对象、用户栈还是内核栈/页缓存）统一标 `owner[pfn] = -2`、`zoneTag = 'GLOBAL'`、`ownerZone = 'GLOBAL'`（不涂成 `Z_NORMAL` 普通绿区），FreePool 空闲片恒为 `owner = -1`。
  - 它们同样严格满足两条物理铁律：① **通用片计数守恒 `FreePool.size + count(owner === -2) === 4096`**（写进 `verifyInvariants` 的 `usesLifetimeZones === false` 分支）；② **任何非共享私有页仍满足 `ownerPid` 纯度、任何页 `liveSlots` 归 0 立即解绑映射并归还 FreePool（绝不留空页私囤）**。分区策略下 `owner` 绝不出现 `-2`。

- **字节守恒恒等式（写进测试与 `metrics.ts` 自检）**：
  ```text
  livePayloadBytes（所有存活块 sizeBytes 之和）
  + sizeRoundingWasteBytes（Σ (槽尺寸档字节 - 块 sizeBytes)，仅多槽槽位）
  + emptySlotBytes（Σ 非空 Slab 页 (totalSlots - liveSlots) * slotSize）
  + bigTailWasteBytes（Σ 独占整片组块 (npages*4096 - sizeBytes)）
  + freePoolFrames * 4096（公共空闲片池总字节）
   + g3PrivateFreeBytes（G3 专属项：Σ_z |privateFreePfns(z)| * 4096，非 G3 模式恒为 0；基础设施在用的栈页本身是未释放独占 Frame-Group 块，其全部页字节已按 sizeBytes 完整计入 livePayloadBytes 且 bigTailWasteBytes 为 0，绝不能再单列加一次）
  = 4096 * 4096 = 16777216（16MB 整）
  ```

  **G3 一片栈页的生命周期状态表（原路借还，无单向漏斗）**：`来源区 z 的 privateFreePfns` —（栈借用：移入 `infrastructureInUsePfns(z)`、记 `infraOriginZone[pfn]=z`，`owner[pfn]` 仍为 `z`）→ `来源区 z 的 infrastructureInUsePfns` —（栈块销毁解绑：移回 `privateFreePfns(z)`、`infraOriginZone[pfn]` 复位 -1）→ 回到 `来源区 z 的 privateFreePfns`。不变量：`|privateFreePfns| + |ownedPfns| + |infrastructureInUsePfns| === quota_z`，公共 `FreePool` 恒为 0；业务区可自由支配的空闲+非空片数 `|privateFreePfns| + |ownedPfns|` 在一轮借还后严格恢复原值（绝不递减）。
- **自检器 `verifyInvariants(mode)` 性能分级（防止拖慢实验）**：
  - `mode = 'fast'`（O(1) 增量标量守恒 + 本次操作触碰页的局部校验，日常跑批每次操作后开启）：由 `pool.ts` 每次 `owner[pfn]` 翻转时维护增量标量 `freePoolCount`、`totalOwnedCount` 与总活槽计数，核对 `freePoolCount + totalOwnedCount === 4096`（G3 分支核对各区私有配额之和），并**只检查本次分配/释放/搬移触碰的页**满足非空归属与页表 `refCount` 同步约束（不遍历全部存活块）。全局 I1/I2/I3 由“所有状态变更必须经统一原语且每次操作局部校验通过”归纳保证；全表无遗漏证明由 `deep` 模式负责；
  - `mode = 'deep'`（O(N) 全表扫描，核对全部 I1~I4 及页表 `PA` 公式与虚拟字节区间不相交、字节守恒式）：在单元测试中每 **1000 次**随机操作执行一次，或测试收尾执行一次；无头批量实验中默认关 deep 扫描，只跑 `fast` 增量自检 + 每局结束跑一次 deep 结算自检。

### 4.3 寿命标签区域的定义与 K=2 / K=3 / K=5 精确配置

区域标签直接代表**寿命快慢**：**快 = 寿命短、快生快死；普通 = 中等普通寿命；慢 = 寿命长的长寿命、慢生慢死**。

#### 默认 K=3 的三个主寿命标签区（冻结默认常量与颜色）

| Zone ID 常量 | 中文标签名 | `classBucket` | 寿命语义与经验参考刻度（推断不用真值） | 标签色（十六进制） |
| --- | --- | --- | --- | --- |
| `Z_FAST` | **快区（短寿命区）** | `'FAST'` | 快生快死、高频周转（经验参考寿命 `< 200` tick） | `#FF6B4A`（亮珊瑚橙） |
| `Z_NORMAL` | **普通区（普通寿命区）** | `'NORMAL'` | 中等寿命、均衡驻留或寿命未知兜底（参考 `200 ~ 2000` tick） | `#10B981`（翡翠绿） |
| `Z_SLOW` | **慢区（长寿命区）** | `'SLOW'` | 慢生慢死、长期驻留（参考 `≥ 2000` tick） | `#3B82F6`（宝石蓝） |
| （公共池，非区）`FreePool` | 公共空闲片池 | — | 未分配给任何区的空闲页片 | `#1E293B`（深灰蓝） |

- 分档参考常量：`SHORT_LIFE_MAX_TICKS = 200`、`LONG_LIFE_MIN_TICKS = 2000`。

#### 区域类型与数组容器（不写死 3 个变量，K 可配）

```ts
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
```

`zones` 容器为 `zones: ZoneRuntime[]`（03 维护），每个 `ZoneRuntime` 含：`cfg: ZoneConfig`、`ownedPfns: Set<number>`（名下非空页集合：G4/A* 含该区业务页、内核缓冲与落在 `fallbackZoneId` 的栈页；G3 只含本区非空业务/内核缓冲页，**不含基础设施借出的栈页**）、`slabPagesByClass: Map<number, Set<number>>`（按槽尺寸档索引的页集合）、`partialPagesBySite: Map<string, Set<number>>`（按 `allocSiteId` 聚簇键索引的未满页集合）、`infrastructureInUsePfns: Set<number>`（仅 G3 使用：记录从本区 `privateFreePfns` 借出尚未归还的基础设施栈页片，释放时原路归还本区 `privateFreePfns`；G4/A* 下恒为空集）。全局另配 `infraOriginZone: Int16Array(4096)`（初始全 -1，仅 G3 栈借出期间记来源区索引）。

**三套可配区域数组（`presets.ts` 中冻结定义）**：

| 配置 | 区域数组（按此顺序排列）与颜色 | `ZoneConfig.classBucket` 顺序 |
| --- | --- | --- |
| **K = 3（默认主方案）** | `Z_FAST` 快区(短寿, `#FF6B4A`)、`Z_NORMAL` 普通区(中寿, `#10B981`)、`Z_SLOW` 慢区(长寿, `#3B82F6`) | `['FAST', 'NORMAL', 'SLOW']` |
| **K = 2（粗二分对照）** | `Z_FAST` 快区(短寿, `#FF6B4A`)、`Z_SLOW` 慢区(长寿, `#3B82F6`) | `['FAST', 'SLOW']` |
| **K = 5（细分寿命对照）** | `Z_UFAST` 超快区(高置信短寿细分, `#FBBF24` 金黄)、`Z_FAST` 快区(短寿, `#FF6B4A` 橙)、`Z_NORMAL` 普通区(中寿, `#10B981` 绿)、`Z_SLOW` 慢区(长寿, `#3B82F6` 蓝)、`Z_USLOW` 超慢区(高置信长寿细分, `#6366F1` 靛紫) | `['UFAST', 'FAST', 'NORMAL', 'SLOW', 'USLOW']` |

各配置每区的 `neutralScorePermille` 写死如下（与 6.2 打分矩阵配套）：K=3 为 `[450, 850, 450]`；K=2（数组顺序 `Z_FAST, Z_SLOW`）为 `[450, 550]`（无普通区时向慢侧中性兜底）；K=5 为 `[450, 450, 850, 450, 450]`。**命名诚实注记**：K=5 的 `UFAST`/`USLOW` 是按高置信度从 FAST/SLOW 细分出的子档（见下方与 6.2 打分规则），并非严格更窄的真实寿命区间，实验报告按“五档细分配置”表述。

#### K = 2 / 3 / 5 的基础寿命倾向参考（最终目标区统一由 6.2 `selectZone` 唯一裁决）

推断器统一先算出 `lifeClass ∈ {'FAST','NORMAL','SLOW','UNKNOWN'}` 与 `pFastPermille, pNormalPermille, pSlowPermille`。**路由目标区的唯一权威函数是 6.2 节的 `selectZone()` 打分函数**（G3 与 G4 共用同一实现，含置信度收缩、压力微调与聚簇加成），下文表格只是未加收缩/微调时的**基础倾向对照（即 6.2 `rawScore` 矩阵最高分的直观含义）**，不存在另一套独立的 `mapLifeBucketToZone` 硬查表路由（消除“4.3 写死映射”与“6.2 收缩后改选普通区”的冲突）：

| 推断结果输入（含义对照） | K = 3 基础倾向 | K = 2 基础倾向 | K = 5 基础倾向（高置信细分规则见 6.2） |
| --- | --- | --- | --- |
| `FAST`（且 `pFastPermille >= 820`） | 倾向快区 `Z_FAST` | 倾向快区 `Z_FAST` | 高置信细分倾向超快区 `Z_UFAST`（普通置信 FAST 倾向 `Z_FAST`） |
| `SLOW`（且 `pSlowPermille >= 820`） | 倾向慢区 `Z_SLOW` | 倾向慢区 `Z_SLOW` | 高置信细分倾向超慢区 `Z_USLOW`（普通置信 SLOW 倾向 `Z_SLOW`） |
| `NORMAL` / `UNKNOWN` | 倾向普通区 `Z_NORMAL` | `NORMAL` 略偏慢侧，`UNKNOWN` 倾向慢区（防快区积压） | 倾向普通区 `Z_NORMAL` |

（特殊铁律：`channel='KERNEL_STACK'` 与 `channel='USER_STACK'` 走基础设施栈通道 `allocStackGroup`，按 4.4/4.5 的 `poolMode` 原池借还或公共池规则取片，**跳过 6.3 业务选页流程**。其它中性内核缓冲（`KERNEL_BUFFER`，4096B Frame-Group）使用 `fallbackZoneId`，K=2 为 `Z_SLOW`、K=3/5 为 `Z_NORMAL`，G3 下从 `privateFreePfns[fallbackZoneId]` 领片。）

### 4.4 区内页片组织：两层对象粒度与寿命分流作用域说明

物理页片 4KB，任务申请 `sizeBytes` 大小不一。统一规定两层规则（G1/G2/G3/G4/G6 全部共享同一套槽尺寸档与片粒度定义以保证公平）：

#### 1. 小对象（`sizeBytes <= 2048`）→ 多槽共享页片（Slab Page）——寿命混放与聚簇的主战场

- 固定 **6 个尺寸档**（向上取整归一档，不足 64B 归 64B 档）：`64, 128, 256, 512, 1024, 2048` 字节。因为**这 6 个尺寸都整除 4096**，每个槽位完整落在一个 4KB 页片内部，永不跨物理页片。
- 每页规格：
  - `64B` 档切 64 槽；`128B` 切 32 槽；`256B` 切 16 槽；`512B` 切 8 槽；`1024B` 切 4 槽；`2048B` 切 2 槽。
- 页片纯度约束（保证整理腾空的页表归属干净）：
  - **非共享私有页**：一个 Slab 页一旦分配给某进程的非共享对象，则 `ownerPid = 该进程 PID`，后续该页所有空槽**只接受同一进程的非共享对象**（不同进程的私有块绝不共用同一非共享 Slab 页，这样合并搬移只需改这一个进程的页表映射与块句柄！）；
  - **共享对象页**：`isShared=true` 的对象只放进专门的共享 Slab 页（`ownerPid = -1`，页内只装共享块，映射建在全局 `kernelSharedPageTable`），共享页**跳过跨槽合并腾空**（按句柄所有权移交与释放规则自然腾空整片归还），杜绝跨进程私有页表改写复杂度。

页片元数据（03 在 `slab.ts` 维护）：

```ts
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
```

- **页片生命周期**：
  - 领新片：从 `FreePool` 领出 1 片 → 分区模式设 `owner[pfn] = targetZone` 并 `Owned_z.add(pfn)`（G1/G2/G6 全局混放模式设 `owner[pfn] = -2`，不写入任何 `Owned_z`）→ 初始化 `SlabPageInfo`（写入 `clusterSiteId` 与 `pageLifeClass`）→ 放入第一个槽；
  - 部分释放：`sys_free` 释放某槽 → `slotBlocks[s] = 0`，`liveSlots--`。若 `liveSlots >= 1`，页片保留在本区 `Owned_z`（成为 partial 半满页，可能产生滞留）；
  - **整片腾空归还（计数层 `shrink`，仅针对 Slab 页的统一函数 `recycleIfPageEmpty`）**：任何释放或搬移操作导致 Slab 页 `liveSlots` 降为 `0` 时，必须按固定顺序调用统一回收函数：① 从该页对应的映射表（按页的映射类型取 `pcb.pageTable` / `kernelSharedPageTable` / `kernelPageTable` 及对应反查表）删除 `pageTable.delete(vpn)`、同步删除反查表项并在对应 `vpn` 占用位图中归还该 `vpn` 位（此时必有 `PTE.refCount === 0`）；② 销毁 `SlabPageInfo` 并从 `ownedPfns`、尺寸档与站点索引中移除；③ 按 `poolMode` 归还片源：G3 将 `pfn` 加入本区 `privateFreePfns[z]`，保持 `owner[pfn] = zIndex` 不变；G4/A* 设 `owner[pfn] = -1` 并调用唯一底层函数 `returnFrameToPublicPool(pfn)`（G1/G2/G6 无 `ownedPfns`，设 `owner[pfn] = -1` 后同样回公共池）；④ 指标分开计数：**只要 Slab 页由非空变为完全腾空退出占用态就执行 `slabPagesRecycled++`**（含 G3 转本区 `privateFreePfns` 的情况）；**只有物理片实际进入公共 `FreePool` 时才逐片执行 `pageRecycleCount++`**（G3 回本区私有池绝不加 `pageRecycleCount`），并发送 UI 事件。**任何路径下物理片进 `FreePool` 前都必须已完成第 ① 步解绑与位图归还，绝不留幽灵 `PTE`。**（独占 Frame-Group 块不建 `SlabPageInfo`、不调本函数，其腾空解绑走下方 `recycleFrameGroupBlock`。）

#### 2. 中大对象（`sizeBytes > 2048`）与内核页缓存 → 独占整组页片（Frame-Group）——页表离散映射

- 需要 `npages = ceil(sizeBytes/4096)` 个**离散物理页片**（不要求 PFN 连续，如 3KB→1 片，5KB→2 片，16KB→4 片，64KB→16 片；页缓存 4096B→1 片）。
- 从 `FreePool` 领取 `npages` 个最小可用 PFN（或当 `FreePool` 不足先走 6.4 救急链），标记 `owner[pfn] = targetZone`，每片在块存活期间**专属于这一个块**（不切槽给别的块，故每片 `liveObjects = 1` 满足 I2！）。页表映射为连续虚拟页段 `vpnBase..vpnBase+npages-1` 到这些离散 PFN 的一一映射（`vaddr = vpnBase*4096`）。
- **独占 Frame-Group 统一释放函数 `recycleFrameGroupBlock(b)`**：先删除 `vpnBase..vpnBase+vpnCount-1` 全部 `npages` 个 `PTE`、同步清理对应反查表（`pfnToVpn` / `kernelPfnToVpn` / `shmPfnToVpn`）并在对应 `vpn` 占用位图中归还全部 `npages` 个连续位，然后将块记录标记释放；物理片按 `poolMode` 与块类别归还：① **G3（`poolMode === 'G3_QUOTA'`）**：普通业务/内核缓冲组页（属 `ownedPfns`）从 `ownedPfns` 移除并回本区 `privateFreePfns`（保持 `owner[pfn]` 为本区索引）；栈组页（在 `infrastructureInUsePfns` 中且 `infraOriginZone[pfn] >= 0`）从对应来源区 `infrastructureInUsePfns[infraOriginZone[pfn]]` 移除、复位 `infraOriginZone[pfn]` 并回 **`privateFreePfns[该来源区]`**（先把该区索引存入局部变量再复位 `-1`）（原路原池归还，绝不进公共 `FreePool`）；② **G4/A*（`poolMode === 'LIFETIME_ZONES'`）**：从 `ownedPfns` 移除（栈页即在 `fallbackZoneId` 的 `ownedPfns` 中），设 `owner[pfn] = -1` 并回公共 `FreePool`，同时 `pageRecycleCount++`；③ **G1/G2/G6（`poolMode === 'GLOBAL'`）**：设 `owner[pfn] = -1` 并回公共 `FreePool`，同时 `pageRecycleCount++`。

#### 3. 寿命分流物理作用域的明确声明（防评委追问“大对象路由有什么用”）

- **寿命选区与页片聚簇真正减少半满页滞留的物理作用域是 `sizeBytes <= 2048` 的多槽 Slab 页片**（共享同一页内的不同对象可以同寿或异寿）。
- 中大对象、内核栈（16KB = 4 片组）和页缓存（4KB 单片）都是**整片组独占**，不存在跨块共享一个槽页的问题，块释放即整片归还；它们的寿命标签归属**仅用于统计标签染色与份额展示**，不会通过改变它们的区归属来降低半满页滞留（因此 6.2 节小对象专用的半满压力微调分 `pressureAdjust` 不对它们生效）。S1 中约 20% 大对象流量因此主要起全形态协同展示作用，内存碎片主战场为 S2/S5/S6（见第 7、8 章）。

### 4.5 共享内存与内核栈的归属规则（不单列固定物理分区）

1. **跨线程/跨进程共享对象（`isShared=true`）**：在分区模式下按推断寿命进入寿命标签区（`UNKNOWN` 倾向 `Z_NORMAL`），放进共享 Slab 页（小对象）或独占片组（大对象），`mappingScope = 'KERNEL_SHARED'`，统一在全局共享页表 `kernelSharedPageTable` 映射 `b.vaddr`（任何进程持句柄都查这张表做标准 MMU 翻译）。释放安全靠 `handleHolders` 所有权移交机制（`BlockRecord.refCount === handleHolders.size` 恒为 1；支持跨线程移交后由消费者线程释放生产者传来的块，记 `crossThreadFreeCount`）。共享 Slab 页不参与槽位搬移整理，完全腾空时走统一回收函数立即整片解绑并按 `poolMode` 归还（G3 回本区 `privateFreePfns`，其余模式回公共池）。
2. **内核栈与用户栈（`channel='KERNEL_STACK'` 与 `channel='USER_STACK'`）**：均为 `Frame-Group` 独占片组（内核栈 4 片 `sizeBytes=16384`、用户栈 2 片 `sizeBytes=8192`），内核栈映射建在 `kernelPageTable`、用户栈映射建在所属进程私有 `pageTable`，不建 `SlabPageInfo`、不发业务寿命学习事件、不参与 `defrag`（`pageKind` 非 `'USER_PRIVATE'` Slab 业务页）。**栈通道取片规则（`allocStackGroup`，先于 6.3 业务分支执行）**：G3 从各区 `privateFreePfns` 整组借出并记入来源区 `infrastructureInUsePfns` 与 `infraOriginZone`（规则见 4.2 I1-G3）；G4/A* 从公共 `FreePool` 取最小 PFN 的 `npages` 片，归属 `fallbackZoneId` 并加入 `ownedPfns(fallbackZoneId)`、`owner[pfn]` 设对应区索引（非空页 `liveObjects=1`，严格满足 I1/I3）；G1/G2/G6 从 `FreePool` 取片标 `owner=-2`。释放统一走 `freeBlockInternal` → `recycleFrameGroupBlock` 按上述 `poolMode` 原路归还（地图上栈页可在归属区色上叠细斜线并用 `flagBits` 位 `1`/`16` 标识）。其中 G4/A* 与 G1/G2/G6 取栈片直接循环调用 `takeFrameFromPool(fallbackZoneId)`（G1/G2/G6 参数传 `targetZone` 任意有效区名但内部 `poolMode='GLOBAL'` 自动标 `owner = -2`、不写 `ownedPfns`）共 `npages` 次（自动完成来源池移除与归属账本）；只有 G3 栈通道走 I1-G3 的跨区 `privateFreePfns` 借用分支（不进 `ownedPfns`）。
3. **内核页缓存与 Socket 内核缓冲（`isKernelOwned=true`）**：`mappingScope = 'KERNEL'`（映射建在 `kernelPageTable`），由内核锚点管理生命周期（`close(fd)` 归零 `closeAnchor` 回收，或 `FreePool` 缺片救急时按需 LRU 回收），`sys_free` 用户通道调用非法；释放后解绑 `kernelPageTable` 并将物理片按 `poolMode` 归还（G3 回所属区 `privateFreePfns`，G4/A* 与 G1/G2/G6 回 `FreePool`）。

### 4.6 BlockRecord 结构（适配标准页表与句柄间接寻址）

```ts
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
```

## 5. 核心灵魂：不被告知寿命，OS 如何感知“快、普通、慢”生命周期（机制创新一、二）

> 区域标签的“快、普通、慢”就是寿命的快慢（短寿、普通寿命、长寿）。本章说明 OS 在不被告知任何寿命数值的前提下，如何通过内核观测与带遗忘滑窗的历史学习推断一个内存请求属于快、普通还是慢寿命。

### 5.1 感知边界白名单（防“偷看答案”）

| 数据来源 | 内核能否合法观测 | 能否进入策略层 `decide` | 说明 |
| --- | --- | --- | --- |
| `sys_alloc` 参数里自报的预期存活时间 | 没有该参数 | ❌ 严禁 | `sys_alloc` 只有 `sizeBytes, isShared` |
| 未来某 tick 会 `free` 或 `EXIT` 的剧本计划 | 只有世界执行层推进才知道 | ❌ 严禁 | 目录隔离 + 剥注释后的 `check_boundaries.mjs` + 未来盲测单测保证 |
| 场景脚本里的 `workloadHintForScenario` 标签 | 世界层脚本生成标签 | ❌ 严禁 | 策略层代码逻辑中扫描到该标识直接报错退出（注释里解释不算违规） |
| 当前进程是否为内核进程/守护身份、KSE 模型（`isKernelProcess`, `KSE.model`）、加载程序名 `programName` | ✅ 能，内核创建时写入 PCB | ✅ 能 | OS 内核天然账本 |
| 系统调用历史序列与滑窗循环模式、实测磁盘 I/O 阻塞占比 `diskIoBlockedPermille` 与网络阻塞占比 `netBlockedPermille`（分开统计）、平均 CPU burst | ✅ 能，syscall 钩子与调度器账本统计 | ✅ 能 | 已发生的行为与实测统计 |
| fd 表实时统计（监听 socket 数、活跃连接数、普通文件数） | ✅ 能，PCB 里现成的 | ✅ 能 | 客观句柄状态 |
| 过去窗口内真实 `free` 或 `EXIT` 回收块的已存活时长（`freeTick - allocTick`） | ✅ 能，内核释放钩子记录 | ✅ 能 | **已发生的历史闭环样本（仅最近 `WINDOW_N=32` 个进滑窗）** |
| 已分配至今**仍未释放**的在途块当前已经活了多久（`tick - allocTick`） | ✅ 能，当前时钟减去过去分配时刻 | ✅ 能（实时瞬态统计、限权折算） | **此刻已成立的事实**，绝不持久累加防重复计权 |

### 5.2 机制创新一：内核生命周期追踪器 `LifecycleMonitor`（支持全形态）

#### 5.2.1 事件订阅（只收已发生事件）

| 事件类型 | 触发位置 | 携带客观字段 |
| --- | --- | --- |
| `EXEC` | 程序加载或内核进程创建 | `pid, programName, role, isKernelProcess, threadLibKind, tick` |
| `SPAWN` | 创建 KSE（KLT/LWP/KTHREAD）或进程 | `pid, kseId, model, tick` |
| `SYSCALL` | 任意系统调用入口 | `pid, carrierKseId, syscallName, nonBlock, tick` |
| `SCHED_STAT` | 每 20 tick 采样内核调度账本 | `pid, cpuUsedDeltaTicks, diskIoBlockedDeltaTicks, netBlockedDeltaTicks, runQueueWaitTicks, windowSpanTicks, tick` |
| `ALLOC` | `sys_alloc` 成功 | `blockId, pid, ownerKseId, sizeBytes, allocSiteId, isShared, isKernelOwned, tick`（**无寿命**） |
| `FREE` | `sys_free` 成功、世界层自然到期释放或进程退出内核回收 | `blockId, pid, sizeBytes, allocTick, freeTick, reason: 'SYS_FREE'/'TIMER_FREE'/'EXIT_RECLAIM'` |
| `FD_CHANGE` | 句柄增删或 socket 连接状态变化 | `pid, listenFdCount, activeSocketFdCount, regularFileFdCount, tick` |
| `KERNEL_TASK` | 内核守护线程执行内部任务 | `kseId, action ('FLUSH_PAGE'/'SCAN_RECLAIM'/'IDLE_SLEEP'), tick` |

`allocSiteId` 生成规范（`types.ts` 或 `templates.ts` 导出 `buildAllocSiteId`）：装载器先遍历**未展开的原始静态指令**，在每个函数 `func` 的原始指令数组内按静态下标 `k = 0, 1, 2, ...` 为每条原始指令分配不可变 `siteTag = 'N' + k`（即 `'N0'`, `'N1'`, …）。随后 `LOOP` 只复制 `LoadedInstr { instr, siteTag }`，展开数组下标只用于 `pc`，绝不写入站点键。执行脚本内 `sys_alloc` 时统一计算 `allocSiteId = buildAllocSiteId(currentFunc, currentLoadedInstr.siteTag)`（即 `` `${currentFunc}@${siteTag}` ``），绝不拼循环次数、PID 或动态 `pc`。**场景导出常量在 `templates.ts` 模块初始化时由模板真实装载结果计算生成，禁止手写固定字符串**：5 个常量对应的固定函数名与定位规则写死为——`SITE_S2_SLOW` → `currentFunc='slow_session_work'`、`SITE_S2_FAST` → `currentFunc='fast_parse_loop'`、`SITE_S4_FAST` → `currentFunc='ctx_fast'`、`SITE_S4_SLOW` → `currentFunc='ctx_slow'`、`SITE_S6_BIZ` → `currentFunc='biz_buf'`；在对应函数的**原始未展开指令数组**中找到指定的目标 `MALLOC` 静态下标 `k`（模板中每个目标函数只含 1 条业务 `MALLOC` 主节点，装载器断言恰好找到 1 个），取其 `siteTag='N'+k`，导出 `SITE_S2_SLOW = buildAllocSiteId('slow_session_work', siteTag)` 等常量，并统一导出 `getTemplateSites()` 返回这 5 个值。场景生成器、BatchArrivalPlan、单测和离线相位评测一律引用这些导出常量，单测断言 5 个常量互不相同且等于运行时真实观测到的对应 `allocSiteId`（用真实事件核对，不做字面量反向硬编码断言）。**硬规范**：同一原始静态指令在任意 LOOP 迭代、任意进程或线程执行时都命中同一个 `allocSiteId`。

- **模型能力边界声明（写进局限页）**：本方案以**静态代码调用点 `allocSiteId`** 为最小画像粒度，假设同一调用点产生的对象在稳态下寿命分布近似同质，或随业务相位整体变化。同一时刻无规律混发半长和半短双峰对象仍属于已知边界情况。

#### 5.2.2 进程观测画像 `ObservedProcessProfile` 与行为标签 `BehaviorTag`

Monitor 为每个活跃进程维护纯观测统计：
- `ageTicks`、`recentSyscalls`（最近 64 次 syscall 名环形缓冲，非阻塞标 `*_nb`）；
- `listenFdCount`、`activeSocketFdCount`、`regularFileFdCount`；
- **`diskIoBlockedPermille` 与 `netBlockedPermille` 分开统计且按执行实体归一（严格落在 `0..1000`）**：统一按 **KSE 实体粒度**统计（含 ULT 连带阻塞导致的宿主 KSE 阻塞 tick，与内核看见的阻塞一致）：分子为该进程窗口内所有 KSE 处于 `DISK_IO`（或 `NET_POLL`）的 KSE-tick 总数，分母为 `windowSpanTicks * max(1, activeKseCount)`（`activeKseCount` 为该窗口内纳入统计的活跃 KSE 数，随 `SCHED_STAT` 事件传入，窗口末值），`permille = Math.min(1000, Math.floor(分子 * 1000 / 分母))`——全部 KSE 全程磁盘阻塞时恰为 `1000‰`，多线程同时阻塞也绝不出现超过 1000‰ 的非法值。单线程 KLT 时与墙钟时间占比完全等价。**网络长连接等待久不代表申请的内存短命，二者分开统计**；
- `avgCpuBurstTicks`（平均连续 CPU 运行长度）、`isRecurringLoop` 与 `serviceLoopRepeat`（末尾长度 3~6 的 syscall 子序列连续重复 ≥3 次判为循环）。

宏观行为标签 `behaviorTag` 按下列优先级从上到下首个命中判定（全部来自实测统计，不看脚本提示字段）：

| 优先级 | `BehaviorTag` | 判定条件 | 对寿命分布的软先验提示（仅作冷启动弱先验） |
| --- | --- | --- | --- |
| 1 | `BT_KERNEL_DAEMON` | `isKernelProcess == true` | 慢寿命为主 |
| 2 | `BT_NET_SERVER` | `isRecurringLoop` 且（`listenFdCount >= 1` 或 `activeSocketFdCount >= 4` 或 `role='DAEMON'`） | 混合型（进程长寿但内部循环申请常短寿，先看混合先验再靠上下文样本细分） |
| 3 | `BT_SESSION_WORKER` | `netBlockedPermille >= 500`（以网络等待为主）或（`activeSocketFdCount >= 1` 且 `diskIoBlockedPermille < 500`） | 普通~短寿命倾向（随连接会话生灭，不机械判超短寿） |
| 4 | `BT_IO_HEAVY_TRANSIENT` | `diskIoBlockedPermille >= 600` 且 `ageTicks >= 40`（磁盘重 I/O 批回合） | 快寿命倾向偏强（磁盘缓冲随单次 I/O 快周转） |
| 5 | `BT_BATCH_STREAM` | `open/read/write/close` 类占窗口 syscall ≥50% 且非循环 | 普通~偏短寿命，批次结束集中释放 |
| 6 | `BT_CPU_SUSTAINED` | `diskIoBlockedPermille + netBlockedPermille <= 200` 且 `avgCpuBurstTicks >= 50` | 慢/普通寿命倾向（计算块跨周期持有） |
| 7 | `BT_UNKNOWN` | 以上均不满足或 `ageTicks < 10` | 中性无偏向 |

### 5.3 机制创新二：三分类寿命在线画像学习与双通道融合推断 `LifecycleInferencer`

推断输出对应寿命三档标签：`lifeClass ∈ {'FAST'（快/短寿）, 'NORMAL'（普通寿命）, 'SLOW'（慢/长寿）, 'UNKNOWN'（拿不准）}`，并附三项寿命概率千分比 `pFastPermille, pNormalPermille, pSlowPermille`（三者相加严格为 1000）、置信度 `confidencePermille` 与有效证据样本数 `effectiveSamples`。

#### 5.3.1 `ProfileStore` 上下文寿命画像库（32 样本固定滑窗 + 实时瞬态超龄观察，治“锁死”）

- **上下文键**：`contextKey = ${ownerKindTag}|${allocSiteId}`（业务用户块判定：`isShared ? 'S' : 'U'`）。**栈块与内核缓冲块不进入寿命滑窗学习**：内核栈/用户栈通过内部栈分配通道领片（不进 Monitor 业务 `ALLOC` 索引），内核页缓存/Socket 缓冲虽可有 `K` 前缀的内部统计展示，但其释放原因是策略驱动的缓存回收，默认不写入寿命滑窗（若后续扩展内核缓冲画像可单独研究）。**注意键里绝不拼宏观 `behaviorTag`**——宏观行为标签会随业务阶段抖动变化，若拼进键里会把同一调用点的历史样本切碎成多份无法积累；`behaviorTag` 只用于查询当前先验权重。
- **固定滑窗环形缓冲（替代无限累加，治“早期学错后期翻不了”）**：
  每个 `ContextStat` 维护一个长度 `WINDOW_N = 32` 的整数环形队列 `ring: Uint8Array(32)`（元素编码 `0=快寿命样本, 1=普通寿命样本, 2=慢寿命样本`）以及写指针 `head` 和窗口内三档计数：
  - `windowSamples`（当前窗口内样本数，`0..32`）；
  - `fastCount`（窗口内 `lifeTicks <= 200` 的样本数）、`normalCount`（窗口内 `200 < lifeTicks < 2000` 的样本数）、`slowCount`（窗口内 `lifeTicks >= 2000` 的样本数）；
  - `totalLifetimeClosed`（**从仿真开始累计的真实释放总次数，仅供界面显示“已学习累计 N 次”，绝不代入后验公式**）。
   - **入队规则（仅自然释放样本进学习，杜绝策略自反馈污染）**：Monitor 内部维护全局块索引 `blockIndex: Map<number, { contextKey: string; allocTick: number }>`——只在用户业务 `sys_alloc` 成功时写入；收到 `FREE` 事件时**先在 `blockIndex` 中按 `blockId` O(1) 查取并删除**（查不到说明是栈块/内部缓冲块，或已回收过，直接忽略不学习），**若 `blockIndex` 查不到该 `blockId`（栈块、内核缓冲块等内部块或未登记块），Monitor 直接忽略返回——不写入 `activeInFlight`、不动滑窗、不报错，也不抛异常**；查到并已从两张表删除后再按 `reason` 区分：**仅当 `reason === 'SYS_FREE'` 或 `reason === 'TIMER_FREE'`（用户主动释放或世界层自然到期释放，均代表已发生的真实寿命）才将样本入滑窗**；`EXIT_RECLAIM`（受进程/线程退出外部截断）、`CACHE_LRU` 与 `ANCHOR_CLOSE`（由内核 LRU/关闭策略决定的释放时刻，若入学会让 OS 把自己的淘汰策略学成任务寿命，形成自反馈偏差）**只清理在途表，不写入滑窗计数**（可另计 `nonProfiledFreeCount` 供诊断）。入滑窗时计算档位 `c`，若 `windowSamples < 32` 则在 `head` 写入 `c`、`head=(head+1)%32`、`windowSamples++`；若已满 32，先取出 `ring[head]` 对应计数器减 1（`c_old===0` 则 `fastCount--` 等），再覆写新 `c` 并把对应新计数器加 1、`head=(head+1)%32`。恒有 `fastCount + normalCount + slowCount === windowSamples ≤ 32`（有专门单测断言）。

- **实时瞬态超龄观察（绝不存成 `ContextStat` 里只增不减的字段！）**：
  - Monitor 额外为每个 `contextKey` 维护一张**当前仍在途块的表 `activeInFlight: Map<blockId, allocTick>`**（与 `blockIndex` 同步写入，业务 `ALLOC` 时插入，`FREE` 时**先从 `blockIndex` 与对应 `activeInFlight` 一并删除**再决定是否入滑窗——同一块绝不可能既在超龄表又在窗口样本里，且重复 `FREE` 幂等忽略）。
  - **推断瞬间**遍历这张表按 `nowTick` 实时算出两个瞬态量。**性能早停规则（利用 JS `Map` 插入顺序即 `allocTick` 非降序，数学上精确等价）**：从表头开始遍历，遇到**首个 `nowTick - allocTick <= 200` 的块立即 `break`**——因为其后插入的所有块年龄都 ≤200 tick，对下面两个超龄计数器的贡献恒为 0！这把每次扫描开销压缩到只与“已活过 200 tick 的老块数”成正比，洪峰新块再多也不拖慢推断：
    - `overdueMidRaw`：当前满足 `200 < (nowTick - allocTick) < 2000` 的在途块数（这些块**已客观确定活过了 200 tick**，不是快寿命块！）；
    - `overdueLongRaw`：当前满足 `(nowTick - allocTick) >= 2000` 的在途块数（这些块**已客观确定活过 2000 tick**，是确定的慢寿命块！）。
  - 下次推断时重新实时统计，块释放或被回收后自动从 `overdue` 消失转入 `ring` 窗口——**结构上彻底杜绝持久累加漂移与双重计权**。
  - **窗口成熟度退避的超龄权重上限（防在途老块压制新闭环样本）**：超龄在途统计的定位是“冷启动样本不足时的补充客观证据”。定义 `overdueCap = Math.max(0, 16 - Math.floor(windowSamples / 2))`（`windowSamples` 为当前滑窗样本数）：冷启动 `windowSamples = 0` 时上限为 16；随闭环样本增多线性退避，**滑窗满 32 个闭环样本时 `overdueCap` 退化为 0**，完全由真实闭环滑窗决定，不让在途老慢块二次投票干扰相位切换。

#### 5.3.2 三分类先验收缩与概率公式（纯整数，输出三项精确相加为 1000）

1. 各 `BehaviorTag` 的三档**冷启动弱先验** `(priorFast, priorNormal, priorSlow)`（每组之和恒等于 1000）：

   | `BehaviorTag` | priorFast（快寿命先验‰） | priorNormal（普通先验‰） | priorSlow（慢寿命先验‰） |
   | --- | --- | --- | --- |
   | `BT_IO_HEAVY_TRANSIENT` | 620 | 280 | 100 |
   | `BT_BATCH_STREAM` | 380 | 500 | 120 |
   | `BT_SESSION_WORKER` | 420 | 480 | 100 |
   | `BT_NET_SERVER` | 380 | 320 | 300 |
   | `BT_CPU_SUSTAINED` | 120 | 430 | 450 |
   | `BT_KERNEL_DAEMON` | 30 | 120 | 850 |
   | `BT_UNKNOWN` | 333 | 334 | 333 |

   > **先验定位声明（答辩必说）**：表中数值（如 `620`）只是经验设定的**冷启动软先验倾向，不宣称有理论最优依据**。伪样本强度统一取很小的 `ALPHA = 8`，意味着它只在样本少于 6~10 个的冷启动早期起温和兜底作用，一旦有十几个真实样本就会迅速被真实数据稀释覆盖。

2. 有效证据分子（纯整数计算；**先检查 `enable_online_profile` 开关**）：
   - **若 `enable_online_profile === false`（消融组 A1）**：不更新滑窗，且推断时滑窗三档计数与超龄折算权重**全部按 0 计**：`nFast = 0, nNormal = 0, nSlow = 0, effTotal = 0`（超龄在途块是客观观测但仍属在线动态证据，为让 A1 成为干净的“零在线证据、只有静态行为先验”对照组，A1 一律不采信——A1 在 S6 中永不随相位翻转）；
   - **若 `enable_online_profile === true`（正常组）**：
     - `overdueCap = Math.max(0, 16 - Math.floor(windowSamples / 2))`；
     - **超龄额度两桶共享一个总上限 `overdueCap`（绝不各自一份导致合计达 2×cap）**，优先把额度分给更确定的 `long` 档、剩余额度再分给 `mid` 档（全整数运算）：`longOverdueWeight = Math.min(overdueCap, overdueLongRaw)`；`midOverdueWeight = Math.min(overdueCap - longOverdueWeight, Math.floor(overdueMidRaw / 2))`。恒有 `longOverdueWeight + midOverdueWeight <= overdueCap`（冷启动总超龄权重严格 ≤16）；
     - **右删失严谨定性（答辩可讲）**：年龄 200~2000 的在途块只客观证明了“**不是 FAST**”，并不证明最终寿命属于 NORMAL（也可能活到 5000 tick）——它们是生存分析里的右删失下界信息，给普通档 0.5 折算权重只是启发式保守折算，并在窗口闭环样本增多后由 `overdueCap` 退避为 0 完全让位给真实寿命样本；
     - `nFast = fastCount`、`nNormal = normalCount + midOverdueWeight`、`nSlow = slowCount + longOverdueWeight`；
   - **`effTotal = nFast + nNormal + nSlow`**（分子之和严格等于分母 `effTotal`，数学归一性精确成立！）。`estimate.effectiveSamples = effTotal`。

3. 后验千分比计算（前两项 `Math.floor`，第三项补齐使三项精确相加等于 1000）：

   ```text
   pFastPermille   = floor( (nFast   * 1000 + ALPHA * priorFast)   / (effTotal + ALPHA) )
   pNormalPermille = floor( (nNormal * 1000 + ALPHA * priorNormal) / (effTotal + ALPHA) )
   pSlowPermille   = 1000 - pFastPermille - pNormalPermille
   ```

4. 置信度千分比：
   - `confObs = floor(effTotal * 1000 / (effTotal + ALPHA))`；
   - `confidencePermille = min(950, max(confObs, behaviorTag === 'BT_UNKNOWN' ? 120 : 300))`。

#### 5.3.3 推断标签判定规则（消除死阈值）

```text
（以下规则严格按从上到下的顺序判定，首个满足即返回）
若 effTotal >= 6（已有足够滑窗闭环与超龄事实证据）：
    若 pFastPermille >= 560 且 pFastPermille 为三项最大 → lifeClass = 'FAST'
    若 pSlowPermille >= 520 且 pSlowPermille 为三项最大                → lifeClass = 'SLOW'
    若 pNormalPermille >= 450 且 pNormalPermille 为三项最大            → lifeClass = 'NORMAL'
    若 pFastPermille >= 500 且 pFastPermille 为最大项                  → lifeClass = 'FAST'
    其余（三项接近混战、方向不明）                                    → lifeClass = 'UNKNOWN'

若 effTotal < 6（新上下文或冷启动早期，不设恒真的死阈值）：
    若 behaviorTag === 'BT_IO_HEAVY_TRANSIENT' → 试探性 'FAST'（弱先验倾向）
    若 behaviorTag === 'BT_KERNEL_DAEMON'      → 'SLOW'
    其余全部情况（含 BT_NET_SERVER、BT_SESSION_WORKER、BT_UNKNOWN 等）→ 'UNKNOWN'（保守进普通区中性页，等样本学习）
```

- **寿命标签到区域的输出关系**：推断器只输出 `lifeClass` 与三档概率（K=5 路由所需的 `pFast/pSlow >= 820` 高置信细分判断在 6.2 `selectZone` 的打分矩阵输入中读取概率完成，推断器本身不返回 `ZoneId`）。
- **A1（`enable_online_profile=false`）“不翻转”的精确前提**：A1 令 `effTotal` 恒为 0，因此**在 `behaviorTag` 不变的前提下**，其推断输出严格恒定不翻转；但 A1 若开启 `enable_behavior_trace`，宏观 `BehaviorTag` 仍随实测行为统计变化，若 `behaviorTag` 自身跨相位切换，5.3.3 冷启动试探规则（如 `BT_IO_HEAVY_TRANSIENT → 试探 FAST`）仍可能使标签改变。S6 特意保持三个相位的到达速率、尺寸档与系统调用构成**严格恒定**（唯一变量是持有寿命），从而 `behaviorTag` 实测保持恒定（实验同时输出 `behaviorTag` 时间序列验证此前提），因此 S6 中 A1 不随寿命相位翻转。
- **滑窗遗忘效果数值核验（可直接写进 PPT 讲学习曲线）**：
  假设某上下文先攒满一窗 32 个慢样本（`nSlow=32, effTotal=32`，判为 `SLOW`，慢概率约 930‰）。之后业务相位变为快周转，每来 1 个新快样本就把窗口里最老的 1 个慢样本挤出。**当窗口已全由新快与残余旧慢闭环样本组成（`windowSamples = 32`，按 5.3.2 超龄权重上限已退避为 `overdueCap = 0`）**时，连续进来 **24 个新快样本**后窗口变为 `nFast=24, nSlow=8, effTotal=32`（`priorFast=120`）：`pFast = floor((24000+960)/(32+8)) = 624‰ ≥ 560` → **`lifeClass` 成功翻转为 `FAST`**！若用无限累加器（如旧 50 慢 + 24 快）此时 `pFast` 只有约 320‰ 根本翻不动——滑窗机制证明“能遗忘重学”。
- **S6 真实时间轴上的“自然排空滞后窗”（必须诚实写进文档、报告与答辩）**：
  上面的 624‰ 是窗口收敛后的组成算例，**不代表业务在 `t=5000` 刚切相，标签就在 `t≈5024` 翻转**。在 S6 中，Phase I 最后一批在 `t≈5000` 前申请的对象持有期长达 `2600~3600` tick，物理上会活到 **`t≈7600~8600`** 才释放进入滑窗。因此在 `t≈5000` 后到旧慢块主体排空之前，新快块的闭环释放与旧慢块的闭环释放会**同时挤进同一个 32 槽滑窗**（若两者同期释放速率接近，窗口内快慢比约 1:1，`pFast` 停留在 400‰ 左右），再加上超龄在途权重的温和影响，**寿命标签的自然翻转点会落在旧相位在途慢块主体排空之后（典型滞后为数千 tick，约一个慢寿命周期量级）**。
  **这不是缺陷而是物理必然**：那些在切换瞬间尚未释放的老慢块确实还在占用内存，OS 若立即把它们改判成“快”反而属于误分类。我们用相位翻转滞后指标组（`phaseFlipLag1/2/MeanTicks`，定义为业务相位切换时刻到推断标签首次连续 100 tick 稳定变为新目标寿命档的时刻之差） 如实记录实测滞后，并在 PPT 画“业务相位虚线 + 标签翻转曲线 + 在途旧慢块存量下降曲线”三对照图展示这一机制深度，绝不篡改滑窗公式硬凑瞬时翻转。

### 5.4 资源锚点生命周期依附机制（`enable_anchor_bind` 开关）

1. **内核自有资源伴随内存（受 `enable_anchor_bind` 管辖；内核有权安全回收，逻辑 UAF 为 0）**：
   - 文件页缓存块（锚点 `INODE_CACHE`）与 Socket 内核缓冲（锚点 `SOCKET_BUF`）。
   - 当 fd 引用归零 `close(fd)` 或连接断开时（这部分属 fd 语义回收，即使关开关也保留基本语义——见 6.5 开关定义），内核回收其名下 `dmaPinCount === 0` 的干净页缓存块和排空 socket 缓冲（走正常释放流程，**这些物理页片解绑后立刻按 `poolMode` 归还（非 G3 回公共片池 `FreePool`，G3 回所属区私有池）**）。
   - **缺片按需 LRU（砍掉每 tick 后台周期扫描以保工期，统一由 `enable_anchor_bind` 控制）**：仅在 `FreePool` 缺片救急（6.4 第 1 步）或 `FreePool` 低于低水位阈值（如 `< 256` 片且距上次扫描 ≥200 tick）时，内核扫描一次页缓存表按 LRU 回收 `dirty == false && dmaPinCount === 0` 的干净页缓存块腾出完整物理片。这属于内核回收自有缓冲，绝不碰用户私有块；`enable_anchor_bind = 0`（消融 A3）时不做缺片按需 LRU，只保留 `close(fd)` 归零回收。
2. **用户对象锚点的职责边界（精简跨层耦合）**：用户块本身的生命周期完全由句柄所有权账本（`handleHolders`）管理，**绝不因锚点关闭而提前释放**。为避免跨层资源上下文耦合与实现分叉，用户侧资源锚点**不作为 6.3 选页排序键参与聚簇**（页内聚簇统一由寿命档 `pageLifeClass` 与调用上下文 `allocSiteId` 承担）；`enable_anchor_bind` 开关只管辖上述内核自有页缓存/Socket 缓冲的缺片按需 LRU 回收。

## 6. 核心决策：寿命亲和选区、页片上下文聚簇与半满页合并腾空（机制创新三）

> 本章把“容量治理（零预留共享片池）”与“寿命搭配（聚簇选区与页片整理）”两层逻辑分开写清：路由决定“去哪个寿命区、放进区内哪一片页”，内存底座决定“如何从公共池领新片、以及公共池紧张时怎么合并腾空还片”。

### 6.1 主观决策器输入与输出契约

输入：
- `req: KernelAllocRequest`（含 `sizeBytes, isShared, isKernelOwned, isKernelStack, allocSiteId, tick` 等，绝无寿命真值与脚本场景标签）；
- 只读区域视图 `zoneSummaries: ZoneSummary[]`（每个寿命区当前拥有片数 `ownedCount`、非共享 Slab 页中半满页占比 `retainedPermille`、各尺寸档 partial 页概况；注意各区**共享同一个物理总量上限与同一个 FreePool**，不存在各区私有最大容量配额）；
- 全局压力视图 `pressure: GlobalPressureView`（`freePoolFrames` 当前公共空闲片数、`freePoolPermille` 千分比、`cpuBusyPermille` CPU 忙碌千分比、`ticksSinceLastCompact` 距上次整理的 tick 数）；
- 感知推断结果 `estimate: LifecycleEstimate`（`lifeClass, pFastPermille, pNormalPermille, pSlowPermille, confidencePermille`）。

输出 `AllocDecision`：

```ts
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
```

### 6.2 第一步：主观寿命选区（快区 / 普通区 / 慢区 怎么选）

1. **铁律优先**（先于寿命打分）：
   - `req.channel === 'KERNEL_STACK' || req.channel === 'USER_STACK'` → 走基础设施栈通道 `allocStackGroup`（G3 原池借还 `privateFreePfns`、G4/A* 落 `fallbackZoneId` 非空页、G1/G2/G6 走 `FreePool`），不进入寿命区评分，内部选片直接生成 `reasonCode = RC_STACK_INFRA` 的决策记录供日志展示，不经过业务 `selectZone`；
   - `req.channel === 'KERNEL_BUFFER' || req.isKernelOwned == true`（内核页缓存/套接字缓冲） → 选定当前配置的 `fallbackZoneId`，`reasonCode = RC_KERNEL_CACHE`。
2. **唯一权威选区函数 `selectZone()`（K=2/3/5 共用同一打分框架，G3 与 G4 完全一致调用）**：

   - **基础亲和分矩阵 `rawScore`（千分制，列顺序严格等于当前预设 `zones` 数组顺序）**：
     - **K=3**（数组顺序 `Z_FAST, Z_NORMAL, Z_SLOW`）：

       | 推断标签 `lifeClass` | Z_FAST | Z_NORMAL | Z_SLOW |
       | --- | --- | --- | --- |
       | `FAST` | 920 | 450 | 100 |
       | `NORMAL` | 350 | 920 | 350 |
       | `SLOW` | 100 | 420 | 920 |
       | `UNKNOWN` | 350 | 900 | 350 |

     - **K=2**（数组顺序 `Z_FAST, Z_SLOW`）：

       | 推断标签 `lifeClass` | Z_FAST | Z_SLOW |
       | --- | --- | --- |
       | `FAST` | 920 | 100 |
       | `NORMAL` | 520 | 600 |
       | `SLOW` | 100 | 920 |
       | `UNKNOWN` | 400 | 650 |

     - **K=5**（数组顺序 `Z_UFAST, Z_FAST, Z_NORMAL, Z_SLOW, Z_USLOW`；依据 `lifeClass` 与概率阈值选对应行，含 `p>=820` 高置信细分）：

       | 输入条件 | Z_UFAST | Z_FAST | Z_NORMAL | Z_SLOW | Z_USLOW |
       | --- | --- | --- | --- | --- | --- |
       | `FAST` 且 `pFastPermille >= 820` | 960 | 500 | 250 | 100 | 60 |
       | `FAST`（其余普通置信） | 350 | 920 | 450 | 100 | 80 |
       | `NORMAL` | 250 | 350 | 920 | 350 | 250 |
       | `SLOW` 且 `pSlowPermille >= 820` | 60 | 100 | 250 | 500 | 960 |
       | `SLOW`（其余普通置信） | 80 | 100 | 450 | 920 | 350 |
       | `UNKNOWN` | 200 | 300 | 900 | 300 | 200 |

   - **置信度收缩**（使用每区自带的 `neutralScorePermille`（4.3 已按 K 配好），绝不写死 `Z_NORMAL`）：
     `score1(z) = floor((rawScore(z) * confidencePermille + z.cfg.neutralScorePermille * (1000 - confidencePermille)) / 1000)`。
   - **半满滞留压力微调 `pressureAdjust(z)`（范围 -60 ~ 0，只对 `req.sizeBytes <= 2048` 小对象计算）**：查看该区名下非共享 Slab 页中半满页占比 `retainedPermille`，若 `> 300‰` 扣分 `-floor((retainedPermille - 300) / 5)`（最低 -60）；**对 `sizeBytes > 2048` 独占整片组对象不计算 `pressureAdjust`**。
   - **上下文页片聚簇加成**：若 `req.sizeBytes <= 2048` 且 `enable_context_cluster == 1` 且 `lifeClass !== 'UNKNOWN'` 且本区已有 `clusterSiteId === req.allocSiteId` 且 `pageLifeClass === lifeClass` 的未满页，加 `+25` 分（总分封顶 1000、最低 0）。
   - **最终裁决**：`targetZoneId` 取总分最高者（平分按 `zones` 数组配置顺序在前者胜，保证完全确定）；`reasonCode` 若 `lifeClass === 'UNKNOWN'` 且落在中性区记 `RC_UNKNOWN_NORMAL`，其余按 6.3 选页命中原因标记。G3 与 G4 调用同一个 `selectZone()`，确保固定配额对照与主方案在选区输入上零差异。

### 6.3 第二步：区内页片选择（适用于启用寿命分区的策略 G3 / G4 / A1–A5）

> **适用范围声明**：本节“寿命区边界 + `pageLifeClass` 过滤 + 寿命标签打分”流程**只适用于划分寿命标签区的策略（G3、G4 与分区类消融 A1–A5）**。对照基线 `G1_FF`、`G2_BF`（纯 FF/BF）与 `G6_SITE_ONLY`（纯站点聚簇、无寿命区）**不走本节流程**，严格按 6.5 节给出的各自专用选页伪代码执行——特别是 G6 不会把 `lifeClass` 当 `UNKNOWN` 传进本节来触发“第一键关闭”，否则 G6 会退化成 G2。**G3 片源口径统一说明**：本节及 6.3 情况 B、6.4 中凡写从 `FreePool` 领新片处，对 `G3` 一律读作从本区私有空闲池 `privateFreePfns[targetZone]` 领片（公共 `FreePool` 在 G3 下不参与分配）。

**前置分支（先于情况 A/B）**：若 `req.channel === 'USER_STACK' || req.channel === 'KERNEL_STACK'`，直接调用 `allocStackGroup(req)`（Frame-Group 2/4 片，规则见 4.5 第 2 条）并返回，绝不进入下面的寿命 Slab 选页或业务 OOM 流程（栈不足由 `pendingSpawnQueue`/`SPAWN_STACK_RETRY` 处理）。`KERNEL_BUFFER`（内核页缓存 4096B 独占 1 片）与 `sizeBytes > 2048` 业务对象走情况 B 独占整片组（G3 下统一从 `privateFreePfns[targetZone]` 领片）。

`targetZoneId` 选定后，在该区内分配页内空间（G4/A* 底层新片来自公共 `FreePool`，G3 来自本区 `privateFreePfns`）：

#### 情况 A：小对象（`sizeBytes <= 2048`，归尺寸档 `slotSize`）

> **重要因果设计**：G4 与 `G6_SITE_ONLY` 的差别正是这一步的“寿命区边界”。G4 把推断寿命标签作为页片共享的边界——即使不同代码行的对象进同一页，**也必须同属推断的同寿命档**；`UNKNOWN` 时不做站点聚簇优先，统一进 `pageLifeClass === 'UNKNOWN'` 的中性页混放，等学习收敛后再分流。

**寿命档单源与池抽象（先于情况 A/B 写死，G5 Oracle 正确性关键）**：

`MemoryManager.sysAlloc` 拿到 `decision: AllocDecision`（普通组来自 `MemoryDeps.decideAllocation` 即 `PolicyEngine.decide`；G5 来自实验 `decideAllocationOverride`）后，**只取一次 `const lifeClass: LifeClass = decision.lifeClassUsed; const targetZone = decision.targetZoneId;`**——下文情况 A 的 `pageLifeClass` 过滤、第一键 `UNKNOWN` 判断、新建 Slab 页的 `pageLifeClass` 写入全部使用这一个局部变量，**内存层绝不自行再调 `LifecycleInferencer` 重算寿命档**（否则 G5 会出现“块按 Oracle 进 FAST 区、新页却写成 UNKNOWN”的自相矛盾；普通组 `PolicyEngine` 填推断寿命档，G5 override 填 Oracle 意图档）。

新片数量判断与取片统一使用以下两个池抽象函数（取代散落的 `if (FreePool.size ...)`，栈通道 `allocStackGroup` 除外见上方前置分支）：

```text
availablePoolSize(targetZone) =
  poolMode === 'G3_QUOTA' ? privateFreePfns[targetZone].size : FreePool.size

takeFrameFromPool(targetZone): number | null   // 业务 Slab 新片 / 业务与内核 Frame-Group / G4 栈页专用
  1. pool = (poolMode === 'G3_QUOTA' ? privateFreePfns[targetZone] : FreePool)
  2. 若 pool.size === 0 返回 null（调用方已先查 availablePoolSize，正常不触发）
  3. pfn = pool 中最小可用 PFN；从 pool.delete(pfn) 移除
  4. 按 poolMode 同步归属账本：
     - poolMode === 'G3_QUOTA'：断言 owner[pfn] === zoneIndex(targetZone)（保持本区索引不变），并执行 ownedPfns(targetZone).add(pfn)
     - poolMode === 'LIFETIME_ZONES'：owner[pfn] = zoneIndex(targetZone)，并执行 ownedPfns(targetZone).add(pfn)
     - poolMode === 'GLOBAL'：owner[pfn] = -2（不写入任何 ownedPfns）
  5. 返回 pfn
```

`takeFrameFromPool` 在分区模式下**原子完成“来源池移除 + `ownedPfns` 加入 + `owner` 账本更新”**，从 `privateFreePfns` 或 `FreePool` 领出的片绝不会再留在空闲集合里被二次分配。多页 Frame-Group 申请在确认 `availablePoolSize(targetZone) >= npages` 后连续调用 `takeFrameFromPool(targetZone)` `npages` 次即天然原子成功。G1/G2/G6（`poolMode='GLOBAL'`）调用 `takeFrameFromPool` 时自动得到 `owner=-2` 且不写 `ownedPfns`，其 6.5 伪代码中的 `FreePool` 判断与 `availablePoolSize` 数值完全等价。

1. **候选页过滤（只在 `targetZone` 本区内找，绝不跨区混填）**：
   从 `zones[target].slabPagesByClass[slotSize]` 取页，保留满足以下条件的页（其中 `lifeClass` 一律指上方 `decision.lifeClassUsed` 单源局部变量）：
   - 页未满（`liveSlots < totalSlots`）；
   - **页类别与纯度匹配**：请求的页类别 `reqKind = req.isKernelOwned ? 'KERNEL' : (req.isShared ? 'USER_SHARED' : 'USER_PRIVATE')` 必须满足 `page.pageKind === reqKind`（直接读 `SlabPageInfo.pageKind` 字段过滤，O(1) 判断）；`reqKind === 'USER_PRIVATE'` 额外要求 `page.ownerPid === req.pid`（同进程纯度规则），共享页 `ownerPid === -1`；
   - **寿命档一致性硬过滤（对全部四档统一无例外）**：一律要求 **`page.pageLifeClass === lifeClass`**（`FAST`/`NORMAL`/`SLOW` 只进同寿命档页，`UNKNOWN` 也只进 `pageLifeClass === 'UNKNOWN'` 的中性页，绝不兜底混进 NORMAL/FAST 页——彻底杜绝半成品学习块污染其它档页面）。

2. **排序键打分选出唯一一页（确定规则，共 3 键）**：对候选页按下面字典序依次比较：
   - **第一键（上下文聚簇优先，仅当 `enable_context_cluster == 1` 且 `lifeClass !== 'UNKNOWN'` 时启用）**：`page.clusterSiteId === req.allocSiteId` 的排最前（得分 1，其余得分 0）；若 `enable_context_cluster == 0` 或 `lifeClass === 'UNKNOWN'`，本键全部视为 0 不区分。
   - **第二键（填满优先，尽早腾整页）**：页内占用比例更高（剩余空槽数 `totalSlots - liveSlots` 越小）的排前面——尽快把接近满的页填满，减少 partial 页数量。
   - **第三键（确定性平局裁决）**：按最小 `pfn` 升序选最小者。

   找到页后在该页分配一个空槽并同步 `PTE.refCount + 1` 与 `pageKind` 核对，返回成功；`reasonCode` 按命中原因标记：若第一键得分 1 记 `RC_LIFE_SITE_PAGE`；否则若 `lifeClass === 'UNKNOWN'` 记 `RC_UNKNOWN_NORMAL`；其余记 `RC_LIFE_ZONE_PARTIAL`。

3. **本区内没有符合上述条件的未满页 → 按统一池抽象领新片**：
   - 若 `availablePoolSize(targetZone) >= 1`：调用 `takeFrameFromPool(targetZone)` 取出 1 个最小 PFN（已在函数内从来源池移除并加入 `ownedPfns` / 设好 `owner`），初始化 `SlabPageInfo`（写入 `ownerPid = (req.isShared ? -1 : req.pid)`、`isSharedPage = req.isShared`、`pageKind = req.isKernelOwned ? 'KERNEL' : (req.isShared ? 'USER_SHARED' : 'USER_PRIVATE')`、`slotSize`、`clusterSiteId = req.allocSiteId`、**`pageLifeClass = lifeClass`（即 `decision.lifeClassUsed`）**），分配第一个空槽并建立 `PTE`（初值 `refCount = 1`），返回成功！（G3 下这里领的是本区 `privateFreePfns[targetZone]`，G4/A* 下是公共 `FreePool`，由 `takeFrameFromPool` 内部分派，绝不手写 `FreePool.size` 判断。）`reasonCode = (lifeClass === 'UNKNOWN' ? RC_UNKNOWN_NORMAL : RC_LIFE_ZONE_NEW)`。
   - 若 `availablePoolSize(targetZone) === 0`（G3 为本区私有空闲池耗尽，G4/A* 为公共池 `f=0`）：进入 6.4【主观救急腾空】；救急后若 `availablePoolSize(targetZone) >= 1` 则回到本步领片（`reasonCode = RC_DEFRAG_RESCUE`）；仍无片可领则返回失败 `RC_STARVE_FAIL`（随后由解释器按 3.5.3 固定 OOM 重试规则处理）。

#### 情况 B：中大对象与内核独占缓冲（`sizeBytes > 2048` 或 `channel === 'KERNEL_BUFFER'`，统一走 `allocFrameGroup` 独占整片组）

统一原子流程 `allocFrameGroup(req, targetZone, npages)`：先检查 `availablePoolSize(targetZone) >= npages`，足够则循环调用 `takeFrameFromPool(targetZone)` `npages` 次拿到离散 `pfns[]`（每片已完成来源池移除与分区 `ownedPfns` 加入），分配最低连续 `npages` 个空闲 `vpn` 段（位图置位）并写入 `PTE[vpnBase+i] = { vpn: vpnBase+i, pfn: pfns[i], refCount: 1, zoneTag }` 与反查表，创建 `BlockRecord`（`vaddr = vpnBase*4096`、`isSlabSlot = false`、`slotSize = npages*4096`）返回成功。Frame-Group 页不建 `SlabPageInfo`；尾页浪费 `npages*4096 - sizeBytes` 只计入 `bigTailWasteBytes`。
- 若 `availablePoolSize(targetZone) >= npages`：直接执行上述 `allocFrameGroup` 原子流程，分配成功；
- 若 `availablePoolSize(targetZone) < npages`：进入 6.4【主观救急腾空】；救急后仍不够 `npages` 则 `reasonCode = RC_STARVE_FAIL` 返回 OOM（注意：失败返回后脚本仍可能继续申请页内小对象槽——如果别的请求命中已有 partial 页空槽，仍可成功！这正是 4.1 表最后一行说明的 `f=0` 语义）。

> **为什么这套 6.3 规则配合 6.5 的 G6 独立伪代码能干净拆开“静态站点聚簇”与“寿命分区学习”？**
> - `G6_SITE_ONLY`（对照组：无寿命区边界、只按 `allocSiteId` 聚簇）执行 6.5 的**全局三步伪代码**：先找全局同 `allocSiteId` 未满页，**找不到时就在全局所有未满兼容页中按填满优先混填（可跨站点、跨真实寿命混住）**；
> - `G4` 走本节流程：先在目标寿命区内按同寿命档 + `pageLifeClass` 过滤，**兜底也只在本寿命标签区内共享同寿命档未满页**，跨寿命混住被寿命推断结果挡住。实验上对比 `G4 vs G6`（寿命区边界相对纯站点聚簇的增量）、`G4 vs A5_NO_COMPACT`（寿命策略相对传统整理的增量，见 8.1 配对链）即可把因果拆开。

### 6.4 第三步：公共空闲片池（FreePool）耗尽时的主观救急腾空、页表同步解绑与真 CPU 扣费

当公共空闲片池领不出足够页片时（G3 下指本区私有空闲池 `privateFreePfns[targetZone]` 领不出足够业务页片，且**业务救急仅限本区配额范围、业务数据页绝不跨区借用私有空闲片**——基础设施栈通道的临时借片原池归还不属于业务配额挪用），按以下固定优先级尝试自救（由 03 的 `manager.ts` 执行，`PolicyEngine` 只给 `requestPageMerge` 建议）：

1. **内核页缓存按需 LRU 回收（通过总装层注入回调，绝不跨模块直改 04 的表）**：
   03 的 `MemoryManager` 在缺片时检查自身构造注入的开关视图/回调（总装层已按当前策略真值表决定是否允许缓存回收，见 9.4 注入说明），需要回收时调用构造注入的窄回调 **`reclaimCleanPageCache(targetFrames: number): number`**（由 `kernel.ts` 连接到 04 的 `devices.ts` 实现）。04 在回调内按 LRU 顺序挑选 `dirty === false` 且所在块无 DMA 钉住的页缓存项，逐项先删 `pageCache` 索引、再调 `kernelFreeInternal` 释放物理页，返回实际腾出的可用页片数（G3 下释放的页片归还本区私有池，G4/A* 下归还公共 `FreePool`）。直到 `availablePoolSize(targetZone)` 达到本次所需片数或无可回收干净缓存。

2. **非共享半满页片合并腾空整理（仅当 `enable_compaction == 1` 时；`G1_FF` 与 `G2_BF` 此开关为 0 从不进入本步）**：
   - **可选源页范围（严格安全边界）**：只在 `page.pageKind === 'USER_PRIVATE'` 且 `page.pinnedSlotCount === 0`（页内没有任何 `dmaPinCount > 0` 的钉住槽；**`SlabPageInfo` 接口没有 `mappingScope` 字段，严禁在页对象上引用它**——`pageKind === 'USER_PRIVATE'` 在 6.3 建页规则下已严格等价于映射建在进程私有页表 `mappingScope='PROCESS'`，无需也不可加冗余字段）的页中挑选；共享页、内核页、非进程映射页和含钉住槽的页一律不动。`isSharedPage` 仅为兼容展示字段，不参与安全判断。源页占用率条件统一改为按槽数比例 **`liveSlots * 2 <= totalSlots`（即占用率 ≤50% 的半满页）**，并按 `liveSlots` 从小到大排序优先挑残留最少的页（避免固定 `liveSlots<=8` 阈值把 64B 档占 20~32 槽的大量可腾空页永远排除在外）；同时设**单次整理总搬移槽位预算 `maxMovedSlotsPerPass = 64`**（与单次最多腾空 16 页上限同时生效）。
   - **目标页兼容条件**：
     - 公共条件：显式 **`target.pfn !== source.pfn`**（目标页绝不能是源页自身，否则 `vpn_old !== vpn_new` 断言必失败！），且 `target` 不属于本轮已被选定为待腾空源页的页面集合（防止刚搬进目标页的内容下一轮又被当源页搬回造成抖动与重复扣费）；`target.pageKind === 'USER_PRIVATE'`、`target.ownerPid === source.ownerPid`（同一进程！不跨私有页纯度边界）、`target.slotSize === source.slotSize`（同尺寸档）、`target.pinnedSlotCount === 0`、`target.liveSlots < target.totalSlots`（未满）；
     - **分区策略（G3/G4/A*）额外条件**：`target` 与 `source` 必须在**同一个寿命区 `targetZone`** 内，且 `target.pageLifeClass === source.pageLifeClass`（保证合并不破坏页寿命档纯度，不把 `UNKNOWN` 页往 `FAST` 页塞）；排序优先把源页填进占用率最高（剩余空槽最少）的同组目标页，减少剩余 partial 页数。
     - **G6_SITE_ONLY 模式**：忽略 `targetZone` 与 `pageLifeClass`（G6 没有寿命区纯度概念），在**全局同 `ownerPid`、同 `slotSize` 的非共享未钉住未满页**中归并；挑选目标页时先优先 `target.clusterSiteId === source.clusterSiteId`（尽量合进同站点页），再按占用率高、最小 `pfn` 平局裁决（G6 调用 `compact('ALL', ...)` 走全局分支）。
   - **两阶段“先规划、够空再搬”保证每次腾空必有净收益**：处理候选源页 `s` 时，先按排序规则收集所有合法目标页的可用空槽数并累加（累加到 `>= s.liveSlots` 即停），**只有当可用目标空槽总数 `>= s.liveSlots` 且本轮累计搬移槽数未超 `maxMovedSlotsPerPass` 预算时，才原子执行整个源页 `s` 的全部槽位搬移并一次性腾空归还该源页**；若可用空槽不足，直接跳过源页 `s` 去尝试下一个候选源页，绝不做“搬了一半目标页全满、已付 CPU 债务却没腾空任何一页”的亏本半成品搬移。
   - **单槽迁移与页表同步解绑规范（严格遵循 3.7 标准 MMU 模型与 I4，缺一步即违规）**：
     对搬动的每个存活块 `b`（原在源页 `(oldPfn, oldSlot)`，搬到目标页 `(newPfn, newSlot)`）按以下固定顺序执行：
     ① **确保目标映射项存在**：`vpn_new = getOrCreateVpnForPfn(targetTable, targetReverse, newPfn)`（由于私有页同进程非空映射必在，`pfnToVpn.get(newPfn)` 正常即可拿到 `vpn_new`，若不存在则按私有 `vpn` 分配规则新建 `PTE { vpn: vpn_new, pfn: newPfn, refCount: 0, zoneTag }` 并同时写入正向表与 `pfnToVpn`）；源页对应 `vpn_old = sourceTableReverse.get(oldPfn)`（必有 `vpn_old !== vpn_new`）；
     ② 更新槽位账本：`source.slotBlocks[oldSlot] = 0, source.liveSlots--`；`target.slotBlocks[newSlot] = b.blockId, target.liveSlots++`，刷新两页 `lastTouchTick`；
     ③ 更新块句柄记录字段（**`vpnBase` 也必须同步改**）：`b.pfns = [newPfn]`、`b.slotIndex = newSlot`、`b.vaddr = vpn_new * 4096 + newSlot * b.slotSize`、**`b.vpnBase = vpn_new`**、`b.vpnCount = 1`；
     ④ **同步维护两个映射页 `PTE.refCount`**：`PTE_src[vpn_old].refCount -= 1`、`PTE_dst[vpn_new].refCount += 1`（两个 PTE 都在同一映射表中——私有页同属 `pcb.pageTable`，合并后总槽数不变）；
     ⑤ **任务句柄不变**：`blockId` 不变，`handleHolders` 与 `BlockRecord.refCount`（句柄持有者数）不变——任务下次访问用标准 MMU 公式 `PA = PTE[Math.floor(vaddr/4096)].pfn*4096 + (vaddr % 4096)` 精确落到新物理槽；
     ⑥ **源页腾空回收（调用统一函数 `recycleIfPageEmpty`）**：当源页 `liveSlots === 0`（此时必有 `PTE_src[vpn_old].refCount === 0`）时，**必须先执行 `sourceTable.delete(vpn_old)` 与 `sourceTableReverse.delete(oldPfn)`**，再销毁源页 `SlabPageInfo` 与寿命区索引（分区模式下 `ownedPfns.delete(oldPfn)`）：G4/A* 模式设 `owner[oldPfn] = -1` 并 `FreePool.add(oldPfn)`；**G3 模式保持 `owner[oldPfn]` 为本区索引不变并把 `oldPfn` 加入本区 `privateFreePfns(z)`**；两种模式均累加 `slabPagesRecycled++`（G4 同时 `pageRecycleCount++`）。
     > **防误删护栏（同时约束普通 `sys_free` 释放路径）**：释放一个槽只执行 `PTE.refCount -= 1` 并清空 `slotBlocks[s]`，**只要 `refCount > 0`（即页内还有其它存活槽）就绝不删除 `PTE[vpn]`、绝不删 `pfnToVpn` 项、绝不归还物理片**；`pageTable.delete` 与 `pfnToVpn.delete` 只允许在 `recycleIfPageEmpty` 中当页 `liveSlots === 0` 时发生。目标页 `PTE[vpn_new]` 在源页解绑前已更新好引用计数，且由于 `vpn_old !== vpn_new` 不会误删目标映射。
   - **CPU 成本真实扣除（不做“只记账不扣时间”的假成本）**：
     - 成本按实际搬移槽数计算：`costTicks = 2 * movedSlots`（每搬 1 槽扣 2 个模拟 CPU tick）；统一指标字段 `movedSlots`（累计实际搬移槽数）与 `compactCpuTicksSpent`（恒等于 `2 * movedSlots` 的累加）。
     - **同步救急整理（`sys_alloc` 缺片直接触发，direct reclaim 语义）**：普通用户调用给发起申请的调用方 KSE 记 `kse.kernelDebtTicks += costTicks`；**若本次 `sysAlloc` 来自世界层 `execWorldLogicalAlloc` 桥（内部调用参数 `opts.skipKseDebtCharge === true`，普通 `sys_alloc` 总线不传此项）**，因代表通道 KSE 永不调度还债，**绝不给该代表 KSE 的 `kernelDebtTicks` 累加**，直接把 `costTicks` 计入 `kernelDebtTicksTotal`（`compactCpuTicksSpent` 同步累加），成本同样不凭空消失。**`kernelDebtTicksTotal` 全局唯一累加规则（只在产生时加一次）**：凡代码中给任何 `kse.kernelDebtTicks` 执行 `+= X`（含创建 KSE 初始债务 `+15`、上下文切换债务 `+3`、普通整理债务 `+costTicks` 等全部来源），必须在紧邻同一处同步执行 `kernelDebtTicksTotal += X`；`skipKseDebtCharge` 的世界桥整理路径也直接执行 `kernelDebtTicksTotal += costTicks`。**后续 CPU 还债只扣减 `kernelDebtTicks` 余额，绝不再给 `kernelDebtTicksTotal` 加第二次**（保证期末未还完的残余债务也已计入累计总开销）。**若当前是 ULT（UCB）发起的 `sys_alloc`，统一行为写死为：只给宿主 KSE 累加 `kernelDebtTicks += costTicks`，不额外修改 UCB 的任何状态**（宿主 KSE 下次被调度时先还债，自然拖慢其上所有 UCB，避免实现两套挂起逻辑）。债务按 3.2.3 节与时间片同步扣减规则扣除。
     - **非紧急后台整理（由 `TickPolicyAdvice` 建议触发）**：交给内核回收守护线程 `kreclaimd` 在其正常获得 CPU 预算时执行，搬移把 `costTicks` 记到 `kreclaimd` 自身的 `kernelDebtTicks` 上，占用真实 CPU 资源。
   - **冷却与限额**：非紧急自动整理冷却期 `compactCooldownTicks = 200` tick，单次最多归还 `maxReclaimPagesPerPass = 16` 个腾空页；`FreePool` 耗尽触发的紧急 direct reclaim 允许破冷却立即执行一次（仍受单次 16 片上限约束）。
3. **仍不够 → 返回申请失败（统计口径与 8.2 严格统一）**：
   若经过上述回收整理后 `availablePoolSize(targetZone)` 仍小于本次所需页片数，`sys_alloc` 本次调用返回 `ok = false`（`blockId = -1`，`reasonCode = RC_STARVE_FAIL`）。**底层单次失败只累加 `initialStarveCount`（并按 `sizeBytes <= 2048` 细分 `initialStarveSmall++` / `initialStarveBig++`），不在此处累加 `oomRejectCount`**。随后由外层 MALLOC 宏机制执行固定重试：普通脚本走 **3.5.3 节解释器 `pendingOp` 分支**（`SLEEP 20` 最多重试 3 次、不消耗 `localRng`），世界层 `BatchArrivalPlan` 逻辑任务走 **7.4.1 独立 `WorldAllocTask` 重试队列**（同样首次 + 最多 3 次 20 tick 重试）；只有 4 次尝试全败最终放弃时才由对应宏执行者调用一次记账：脚本解释器调 `host.reportMacroOomReject(sizeBytes)`，世界层任务直接调 `memory.recordMacroOomReject(sizeBytes)`（03 内部统一累加 `oomRejectCount` 及 Small/Big 各一次）。

### 6.5 策略开关与预设（供桌面下拉选择、消融实验与对比基线）

**`PolicySwitches` 五个独立布尔开关（主方案 G4 默认全为 1）**：

| 开关名 | 默认 | 作用位置 | 关掉它的精确效果 |
| --- | --- | --- | --- |
| `enable_behavior_trace` | 1 | Monitor 宏观行为标签 `BehaviorTag` 判定（提供三分类先验与冷启动试探规则） | 行为标签恒为 `BT_UNKNOWN`，只按中性先验与在线滑窗样本学习 |
| `enable_online_profile` | 1 | `ProfileStore` 32 样本滑窗在线学习更新与超龄证据折算 | **关闭全部在线学习证据**：不更新滑窗，推断时滑窗计数与超龄权重全为 0（`effTotal = 0`），只剩当前 `behaviorTag` 静态先验与 5.3.3 冷启动试探规则 |
| `enable_anchor_bind` | 1 | 内核页缓存/套接字缓冲的锚点依附、**缺片按需 LRU 与低水位按需 LRU** | 不做缺片/压力按需页缓存 LRU 回收（仍保留 `close(fd)` 引用归零时的正常语义回收） |
| `enable_context_cluster` | 1 | 6.3 第一键（同寿命档内同 `allocSiteId` 优先）及 6.2 聚簇加分 | 分区策略跳过第一键与聚簇加分，只按寿命档内填满优先与纯度填页（G6 的站点聚簇规则见 G6 独立伪代码） |
| `enable_compaction` | 1 | 6.4 非共享半满页合并腾空整理（`kreclaimd` 非紧急整理与 `sys_alloc` 缺片 direct reclaim） | 从不做槽位合并搬移，半满页只靠自然释放腾空 |

#### 五开关 × 各策略组真值表（动工前写死，杜绝混杂变量歧义）

| 组别 | `behavior_trace` | `online_profile` | `anchor_bind`（仅内核页缓存按需/低水位 LRU 范围，由总装层注入回调落实） | `context_cluster` | `compaction` | 分区模式 `usesLifetimeZones` 与 `owner` 标记 |
| --- | --- | --- | --- | --- | --- | --- |
| `G1_FF` | 0 | 0 | **1**（享有同样的页缓存救急 LRU，防止容量线因缓存回收有无而混杂） | 0 | **0**（传统无整理基线） | **false**：不分 `zones`，占用片统一 `owner = -2`（全局占用） |
| `G2_BF` | 0 | 0 | **1**（同 G1） | 0 | **0**（传统无整理基线） | **false**：不分 `zones`，占用片 `owner = -2` |
| `G3_FQ` | 1 | 1 | 1 | 1 | **1** | true：寿命区固定私有配额片池（豁免 I2 公共池零私囤约束，满足 I1-G3 私有配额守恒） |
| `G6_SITE_ONLY` | 0 | 0 | 1 | **1**（注：G6 走独立伪代码，`context_cluster` 只指其 `allocSiteId` 站点聚簇，**不调用寿命推断**） | **1** | **false**：不分 `zones`，占用片 `owner = -2`（全局占用） |
| `G4_OURS` | 1 | 1 | 1 | 1 | 1 | true：零预留共享 FreePool + 寿命标签区，`owner ∈ 0..K-1` |
| 消融 `A1 / A2 / A3 / A4 / A5` | 除对应组为 0 外全为 1 | 同左（`A1` 对应组为 `online_profile=0`） | `A3` 为 0 其余为 1 | `A4` 为 0 其余为 1 | `A5` 为 0 其余为 1 | true（同 G4，共享寿命区与公共池） |

**`poolMode` 与 `usesLifetimeZones` 固定配对表**（构造 `MemoryManager` 时经 `MemoryDeps.poolMode` 注入为构造期只读配置；桌面下拉切换策略时按本表与 `usesLifetimeZones` 一并重建注入，二者绝不矛盾）：

| 策略组 | `usesLifetimeZones` | `MemoryDeps.poolMode` | 栈通道 `allocStackGroup` 行为 |
| --- | --- | --- | --- |
| `G1_FF` / `G2_BF` / `G6_SITE_ONLY` | `false` | `'GLOBAL'` | 从公共 `FreePool` 领 `owner=-2`，释放回 `FreePool` |
| `G3_FQ` | `true` | `'G3_QUOTA'` | 从各区 `privateFreePfns` 借入 `infrastructureInUsePfns`，释放按 `infraOriginZone` 原路归还 `privateFreePfns` |
| `G4_OURS` / `A1–A5` / `G5_ORACLE` | `true` | `'LIFETIME_ZONES'` | 从公共 `FreePool` 领、归入 `fallbackZoneId` 的 `ownedPfns`，释放回 `FreePool` |

#### 各组精确选页规则（G1/G2/G6 专用伪代码 + 分区组 6.2/6.3）

- **`G1_FF — First-Fit 首次适应`**（`usesLifetimeZones = false`）：
  1. 小对象候选为全局所有 `slotSize === reqSlot` 且满足 `page.pageKind === reqKind` 的未满 Slab 页（`reqKind` 按 6.3 公式由 `isKernelOwned`/`isShared` 决定；非共享私有页额外要求 `ownerPid === req.pid`；**不看寿命、不看 `allocSiteId`、不看锚点**）；
  2. 按**最小 `pfn` 升序**找第一页，在该页内取最小序号空槽 `slotIndex` 分配；无未满候选页则从全局 `FreePool` 领最小 `pfn` 新片（标 `owner = -2`）；`FreePool = 0` 时进入 6.4 救急链（其中只有第 1 步页缓存 LRU 生效，第 2 步合并腾空因 `enable_compaction = 0` 不执行）；
  3. 大对象与内核块从全局 `FreePool` 取最小 `npages` 个空闲 `pfn`（离散整片组，标 `owner = -2`），不足则走同一救急链后返回失败。
- **`G2_BF — Best-Fit 最佳适应`**（`usesLifetimeZones = false`）：
  候选过滤与 G1 完全相同；小对象排序键改为**① 页内剩余空槽最少（`totalSlots - liveSlots` 最小，最满最贴合）② 最小 `pfn`**；无未满页时从 `FreePool` 领新片。大对象与内核块同 G1（取最小 `npages` 个空闲 `pfn`）。`enable_compaction = 0`。
- **`G6_SITE_ONLY — 纯代码站点聚簇对照`**（`usesLifetimeZones = false`，不走 6.3！严格按下面独立 3 步伪代码）：

  ```text
  G6 小对象选页（全局统一池视图，固定 slotSize 且 page.pageKind === reqKind（含共享页 isSharedPage 区分）与非共享页 ownerPid 纯度，同样受 enable_context_cluster 控制第一键）：
  1. 在全局所有未满兼容页中：若 enable_context_cluster == 1，筛 clusterSiteId === req.allocSiteId 的页 → 有则选剩余槽最少、再最小 pfn 的页；
  2. 无（或聚簇开关关闭）→ 在全局所有未满兼容页中选剩余槽最少、再最小 pfn 的页（此时跨 allocSiteId、跨真实寿命混填）；
  3. 无 → 从 FreePool 领最小 pfn 新片（标 owner[pfn] = -2，SlabPageInfo.ownerZone = 'GLOBAL'、clusterSiteId = req.allocSiteId、pageLifeClass = 'UNKNOWN' 仅占位展示不作过滤）。
  ```

  G6 **完全不调用寿命推断与寿命区打分**，`G6` 的 `pageLifeClass` 字段固定填 `'UNKNOWN'` 仅作占位、不用于任何选页或合并过滤。G6 的 6.4 合并腾空（`enable_compaction = 1`）忽略 `targetZone` 和 `pageLifeClass`，在全局同 `ownerPid`、同 `slotSize` 的非共享未钉住未满页之间按上文 6.4 G6 规则归并。G6 大对象与内核块规则同 G1（从全局 `FreePool` 领最小 `npages` 片，标 `owner = -2`）。
- **`G3_FQ — 固定配额寿命三区（检验双栈式零预留价值）`**：寿命选区推断与 `G4` **完全一致**（共用 `LifecycleInferencer` 与 `selectZone` 选区打分），**上下文聚簇与合并腾空逻辑也与 G4 完全一致**，唯一差别是业务片池分配模式：4096 片在初始化时按固定配额预分给各区**私有片池**（K=3 时快/普通/慢固定 `1365 / 1366 / 1365` 片，K=2 时 `2048 / 2048`，K=5 按 `819 / 819 / 819 / 819 / 820` 切分，总和恒为 4096）。**业务数据分配**只能使用本区 `privateFreePfns` 和本区 `ownedPfns` 未满兼容页（分配时先在本区 `ownedPfns` 内按 6.3 同区同寿命档兼容规则找未满页填槽；无可用未满页时从本区 `privateFreePfns` 领出一片格式化为新 Slab 页，该页随即进入 `ownedPfns`），**业务数据私有空闲片绝不跨区借给其它区业务使用**；唯一的跨区临时借用是内部基础设施栈通道按 I1-G3 规则原路借还原池（借出期间记在 `infrastructureInUsePfns` 单列展示，释放立即回到原来源区 `privateFreePfns`）。本区业务私有片耗尽即返回失败（进入 6.4 **仅限本区私有页池内**整理与统一 OOM 重试规则，业务不借用邻区空闲、也绝不借用公共池，`FreePool.size === 0`）。G3 的不变量自检走 4.2 专属 `I1-G3` 分支（豁免 I2 公共零私囤约束），不与 G4 的 `FreePool` 守恒断言混用。
- **`G4_OURS — SimOS 主观寿命聚簇方案（默认推荐）`**：零预留共享 `FreePool` + 寿命标签区 + 5 开关全为 1，严格走 6.2 与 6.3。
- **消融预设（基于 G4 每次只关 1 个开关，其余与 G4 完全一致）**：`A1_NO_PROFILE`（`enable_online_profile = 0`，含超龄权重全关）、`A2_NO_BEHAV`（`enable_behavior_trace = 0`）、`A3_NO_ANCHOR`（`enable_anchor_bind = 0`，关缺片 LRU）、`A4_NO_CLUSTER`（`enable_context_cluster = 0`）、`A5_NO_COMPACT`（`enable_compaction = 0`）。
- **`G5_ORACLE`（展示名 `Oracle-Life` 先知意图寿命档参考，仅无头实验脚本可调，UI 下拉框不出现）**：所有业务申请的**计划持有时间纯函数**由世界层统一提供：`computePlannedHoldTicks(rootSeed, scenarioId, refTick, logicalTaskOrdinal, allocSiteId, siteCallOrdinalInTask): number`。该函数内部以 `(rootSeed, scenarioId, logicalTaskOrdinal, allocSiteId, siteCallOrdinalInTask)` 整数哈希（`Math.imul` 雪崩混合）为种子调用 `mulberry32`，在场景对该 `allocSiteId` 规定的**冻结持有区间**（S4 快 `50~90`/慢 `3500~4500`；S6 按 `refTick` 所属相位 `0~4999` 取 `2600~3600`、`5000~11999` 取 `60~110`、`>=12000` 取 `2600~3600`；S2 按站点对应慢 `2200~3800`/快 `60~140`；S5/H-S* 取场景生成器为对应负载类别配置的同一冻结区间）内做整数均匀抽样。**它是无状态纯函数**：不消耗 `arrivalRng`、`localRng` 或共享 `oracleRng` 的可变游标，因此在 G1/G2/G3/G4/A1–A5/G5 **所有策略组下结果完全相同**，且不受 OOM 重试次数或 CPU 调度时机影响。**各组共享与桥接链**：S4/S6 的 `BatchArrivalPlan` 在生成计划时直接调用本纯函数预填每个条目的 `plannedHoldTicks`；普通脚本 `MALLOC` 在首次进入宏（非 OOM 重试）时由解释器把 `siteCallOrdinalInTask` 与 `currentAllocRefTick` 记入 `ExecContext`；内核桥向 `MemoryDeps` 注入只读回调 `getCurrentAllocCallOrdinals(siteId)`，返回当前正在执行 `sys_alloc` 的 `{ logicalTaskOrdinal, siteCallOrdinalInTask, refTick }`（普通脚本读当前 `ExecContext`；世界层逻辑任务在同步 `sysAlloc` 调用栈期间返回该任务自身的固定三元组）。无头跑批器 `tools/run_experiments.ts`（唯一允许 import `oracle_policy.ts` 的文件）为 G5 构造 4 参覆盖函数 `decideAllocationOverride(req, zones, pressure, queryCurrentOrdinals)`：在函数体内直接调第 4 参 `queryCurrentOrdinals(req.allocSiteId)` 拿到序号三元组后调 `computePlannedHoldTicks` 算出计划持有时间，再按 `<=200 → FAST`、`200 < h < 2000 → NORMAL`、`>=2000 → SLOW` 转成 `LifeClass` 传给 `oracle_policy.ts` 的路由函数（复用 G4 的 `selectZone` 与页选择逻辑，仅替换寿命标签输入）；普通策略组的 `decideAllocation` 直接绑定 `PolicyEngine.decide`，不读取该回调。键值 `(logicalTaskOrdinal, allocSiteId, siteCallOrdinalInTask)` 与寿命值都**不进 `KernelAllocRequest`、不进普通策略接口**，`oracle_policy.ts` 依然只被 `tools/` 引用。**诚实定位**：真实 `freeTick` 受未来调度、锁等待、I/O 完成、OOM 重试和策略自身干预影响（S4/S6 自然释放以 `allocTick + plannedHoldTicks` 落地，OOM 重试会使实际释放比首次计划 tick 晚，但持有期精确等于 `plannedHoldTicks`；非计划场景持有期还受脚本后续调度影响），分配瞬间普通 OS 并不能读取未来释放时刻；且即便拿到完美意图寿命档，固定尺寸档、同进程纯度与选页启发也不保证数学全局最优。因此该组只作**“先知意图寿命标签参考”灰色虚线**对照，**绝不称为“理论上界”**。

#### 全局混放模式（G1/G2/G6）的界面份额条与矩阵染色约定（防视觉误导）

- 当当前策略 `usesLifetimeZones === false`（G1/G2/G6）时，顶部“份额伸缩条”**不显示快/普通/慢三色区**，切换为两段条：**单段“全局混放占用（`owner = -2` 页数，灰蓝 `#64748B`）” + “公共空闲片池 `FreePool`（深灰 `#1E293B`）”**，两段宽度之和恒为 4096（同样体现“总容量固定、占用动态消长”）；64×64 页片矩阵上 `owner = -2` 的格子统一染**灰蓝 `#64748B`**（`MemoryRenderSnapshot.zoneIndex` 用特殊值 `254` 编码），而不是涂成普通区绿色 `#10B981` 误导观众。分区策略（G3/G4/A*）下份额条才显示 `K` 个寿命区颜色段 + 深灰公共池段。`ZoneSummary` 数组仅在分区策略下按区返回统计，全局混放模式下返回空数组、UI 从 `freePoolFrames` 计算全局占用数。

## 7. 桌面软件界面设计、预设仿真场景与策略对比模式（无游戏关卡设定）

### 7.1 界面整体定位与三大工作视图

- 桌面窗口默认 `1520 × 960`，深色科技配色（底 `#0B1020`、面板 `#141B2D`、强调青 `#38BDF8`）；寿命标签色全局统一：**快区 `#FF6B4A`（橙）、普通区 `#10B981`（绿）、慢区 `#3B82F6`（蓝）、公共空闲片池 `#1E293B`（深灰）**。切到 K=2 或 K=5 区配置时，公共池始终深灰，寿命区按 4.3 节预设调色板分配颜色并在图例标明对应寿命区间名。**当策略切到 `G1_FF / G2_BF / G6_SITE_ONLY`（`usesLifetimeZones=false`）时，份额伸缩条自动切换为两段显示：灰蓝“全局混放占用（`owner=-2`）” + 深灰“公共 FreePool”**，页片矩阵上 `owner=-2` 的片统一染灰蓝 `#64748B`（不伪装成普通区绿页，避免观众误以为传统组也在寿命区里分配）。
- 顶部标签切换三大视图：**① 全景仿真工作台**、**② 进程/线程形态与映射实验室**、**③ 对比分析与实验数据视图**。

#### 视图一：全景仿真工作台布局

```text
┌──────────────────────────────────────────────────────────────────────────────────────────┐
│ 原生软件菜单：文件(导出实验CSV/配置) | 视图(全屏/缩放) | 仿真(运行/暂停/单步) | 帮助(跨机一致性自检)│
├──────────────────────────────────────────────────────────────────────────────────────────┤
│ 配置栏：仿真场景[S1~S6 / 留出H-S1,H-S2 / 自定义] | 种子[42] | 策略[G1/G2/G3/G6/G4/消融] | 调度[RR/PRI]      │
│        | 虚拟CPU核[4] | 寿命区数K[3/2/5] | [复位加载] | 仿真时钟 tick: 4820                     │
├──────────────────────────────────────────────────────────────────────────────────────────┤
│ 多核 CPU 运行条：[核0: KSE#12(KLT) PID3] [核1: kreclaimd整理] [核2: kflushd刷盘] [核3: 空闲]          │
│ 全局指标条：公共池剩余片 1482/4096 (36%) | 准入率 98.4% | 正常释放块 312 | 半满页比 14% | OOM 8     │
│ 异常告警角标：持锁异常退出次数 abnormalLockExitCount（为 0 时隐藏，>0 时红色闪烁提示）              │
├──────────────────────────────────────────────────────────────────────────────────────────┤
│ ★ 双栈计数投影“动态份额伸缩条”（各区当前片数 n_z 的占比可视化，非物理地址边界）：           │
│ [快区 18.2% (橙)] [普通区 22.5% (绿)] [慢区 22.1% (蓝)] [══════ 公共空闲片池 37.2% (深灰) ══════]  │
├──────────────────┬──────────────────────────────────────────────────────┬────────────────┤
│ 左栏：进程/线程树 │ 中央：64×64 物理页片染色矩阵（4096 片 4KB 物理页）     │ 右栏：内核洞察   │
│  - 按 PID 分组   │  - 深灰格=公共空闲片池 FreePool 的片                  │ ① 主观决策旁白流 │
│  - 模型角标      │  - 橙色格=快区当前拥有的片（格内亮度=槽占用率）       │  (reasonCode+理由)│
│  (KTHREAD/KLT/   │  - 绿色格=普通区片；蓝色格=慢区片（内核栈带斜线）     │ ② 生命周期推断   │
│   ULT/LWP/Fiber) │  - 支持滚轮缩放、拖拽平移、双击复位；悬停显示详情     │  选中进程/上下文：│
│  - 状态圆点与    │  - 点击格弹出：PFN、所属寿命区、ownerPid/共享页标记、 │  磁盘/网络阻塞占比│
│    阻塞原因      │    slotSize、liveSlots/总槽、pageLifeClass、句柄列表   │  推断标签徽章     │
│  - 锁等待队列数  │                                                      │  寿命概率分布条   │
│                  │                                                      │  滑窗样本数/32与  │
│                  │                                                      │  累计已释放次数   │
├──────────────────┴──────────────────────────────────────────────────────┴────────────────┤
│ 底部仿真控制与在线实验激励面板：                                                          │
│ [▶运行/⏸暂停] [⏭单步10 tick] 倍速[0.5x/1x/2x/5x] [⏩预跑快进到tick] [🧹手动半满页合并腾空]  │
│ 外部任务到达速率滑块 | 负载寿命比例调节滑块 | [⚡注入短寿洪峰] [🆕注入未知新程序] [💾触发磁盘高负载] │
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

- **动态份额伸缩条的含义（专门呼应双栈计数投影）**：总长恒代表 4096 片，橙/绿/蓝三段的宽度严格等于 `n_z / 4096`（各区当前名下非空页片数占比），深灰段是 `f / 4096`（公共池片数占比）。你会亲眼看到：
  - 快区申请增多并从公共池领新片时，橙段向右伸展吃深灰段（你多我少）；
  - 某寿命区不再有任何存活对象时，该区名下 0 片，色段宽度缩成 **0（彻底消失）**；
  - 深灰段缩到 **0（`f = 0`）**时，三色段宽度**不再变宽（`n_z` 无法继续扩张）**——**但注意：此时三色格子内部的亮度（页内槽位占用率）仍可能继续上升、已容纳的存活对象字节数仍可继续增加**，因为已有页内的空槽还能继续分配！直到页内也没有合适空槽、且内核回收/合并腾空仍腾不出完整页片时，新申请才 OOM（经固定重试）。现场演示讲到这一点时反而能体现对模型的透彻理解。
  - **G3 固定配额模式下的份额条特殊显示（`layoutMode = 'G3_QUOTA'`）**：G3 初始化已把 4096 片切进三个私有池，公共 `FreePool` 恒为 0；份额条若只画“非空占用 + 公共 FreePool”会因基础设施借用段缺失而凑不满 100%。因此 G3 下每个寿命区 z 依次画三段紧邻色块：**纯色段 = 本区非空业务/内核缓冲占用片数 `ownedCount`**（`ZoneSummary.ownedCount`），**同色半透明细斜纹段 = 本区私有空闲片数 `privateFreeCount`**（`ZoneSummary.privateFreeCount`，矩阵格 `flagBits` 含位标志 `8`），**深色描边细斜纹短段 = 本区被基础设施栈借出的片数 `infrastructureInUseCount`**（`ZoneSummary.infrastructureInUseCount`，矩阵格 `flagBits` 含位标志 `16`），末尾再画公共 `FreePool`（深灰，宽恒为 0）。各物理段宽度严格满足 `ownedCount + privateFreeCount + infrastructureInUseCount + FreePool.size === 4096`，总宽恒为 100%（`4096` 片）；当栈借用全部归还后 `infrastructureInUseCount` 归零，私有空闲段回到初始配额宽。`infrastructureInUseCount > 0` 直观展示临时栈借用，业务分配从不跨区动用 `privateFreeCount`（业务 H2 对照成立）。

- **页片染色矩阵的视觉反馈（动效与真实事件一一对应）**：
  - 从公共池领新片：深灰格闪烁变成该区标签色；
  - 页内单个槽释放但仍有其它存活块：格内亮度下降（直观展示半满滞留）；
  - 整片腾空归还公共池：彩色格褪回深灰并扩散一圈青色光晕（页框层 `shrink` 归还视觉化）；
  - 半满页合并腾空：把非共享半满页里的存活槽块用流光“吸”到同进程同寿命区的其它页片里（全局混放模式下吸到同进程其它未满页），腾空的页接连变回深灰，深灰公共段随之回涨（同时顶部发起调用的 KSE 显示“内核整理中（内核债务）”提示，对应 `kernelDebtTicks`）；
  - 所有动画只消费事件队列与渲染快照，1x 与 5x 倍速结果指纹 100% 相同。

- **“预跑快进到指定 tick”控制（为 S6 长滞后相位翻转现场演示准备）**：输入目标 `targetTick` 后，暂停画面刷新，纯循环调用同一个内核 `step` 函数推进到 `targetTick` 后自动恢复实时渲染；因引擎完全确定且无外部随机源，预跑结果与从 0 正常播放完全一致（有指纹一致性保证）。典型用法：S6 可预跑至 `t=4950`（第一次相位切换时刻 `t_switch=5000` 前夕，用于讲“旧慢块尚未排空”的机理）；若目标是**预跑后现场立刻看到翻转**，Phase I 慢块持有 `2600~3600` tick 决定其自然释放主体落在约 `7600~8600` 区间，因此**不在 `7350` 这种早于排空主体的固定点赌直播**——首轮 D5 跑批测得实测第一次翻转稳定点 `t_stable` 后，把 S6 现场预跑目标写进演示配置 JSON 为 **`max(5000, t_stable - 150)`**（首轮未出前默认填 `7900` 并保留预跑曲线图/90 秒预录视频双保底）。

#### 视图二：进程/线程形态与映射实验室（全形态演示核心页）

- 上半部动态节点连线图：底层“虚拟 CPU 核”、中层“内核实体 KSE/LWP（标注各自挂着的 16KB 内核栈占用与 `kernelDebtTicks` 债务状态）”、上层“用户线程 UCB / 协程 Fiber”三层实时连线与执行流光点。
- 一键本质差异实验按钮 **“让其中一个线程发起磁盘 I/O 阻塞”**：
  - `1:1 KLT`：只有发起者 KSE 变灰 `BLOCKED`，兄弟 KLT 继续亮绿并行；
  - `M:1 ULT`：宿主 KSE 整体变灰，同组所有 UCB 显示“连带挂起”，连线流光停止；
  - `M:N LWP`（静态固定映射）：连线创建时确定不迁移；阻塞 LWP 变灰并显示其上绑定的 UCB 连带停滞，其它非阻塞 LWP 上的 UCB 连线继续流动。支持切换 N 值对比载体数与连带阻塞范围。
- 下半部左侧成本表（当前固定 16 执行流 fixture 下对比 `KLT / ULT(M:1) / LWP(M:N) / FIBER` 的**内核栈物理页片数**、用户栈物理片数、内核切换次数 vs 用户态切换次数、连带阻塞 tick 数 `carrierBlockCascadeTicks`）。
- 下半部右侧“全形态负载运行矩阵”：列出当前系统中重 I/O（含磁盘重 I/O 子类与网络长等会话子类）、计算密集、交互响应、后台批处理、常驻服务、实时约束各类负载的代表进程/线程、实现模型、实测 `diskIoBlockedPermille` 与 `netBlockedPermille`、平均 burst、持有页片数与寿命推断标签。

#### 视图三：对比分析与实验数据视图

- **同负载双实例并排对比**：左侧选基线（`G1 / G2 / G3 / G6`），右侧选 `G4`（或可任意互换），两边加载**完全相同的 `ScenarioPlan` 外部到达计划**同步 tick 推进。
- 上方并排两个缩略页片染色矩阵，下方画实时曲线：
  1. **公共空闲片池剩余片数曲线（FreePool 水位曲线）**；
  2. **半满滞留页片比例与累计准入成功率曲线**（配对看，防止“少干活显得干净”）；
  3. **累计 OOM 拒绝次数与完成任务批次完成数曲线**；
  4. **累计 Slab 整片归还公共池次数（周转率）曲线**。
- 底部**客观指标对比表**：列出左右两边各指标的当前值、差值与百分比，配“导出实验 CSV”按钮调 Electron 原生另存为窗口保存文件。

### 7.2 全形态任务微指令脚本格式（只描述行为，不含寿命）

```ts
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
```

- **微指令解释器所有权与窄接口**：`interpreter.ts` 只通过窄接口 `ExecHost`（完整类型签名见 9.4 `ts` 块：`syscall(ctx, call)`、`sleep`、`yieldUser`、`touch`、`reportMacroOomReject`）驱动执行，不 import 策略内部文件。
- **静态装载与 `siteTag` 自动派生（不在 `MicroInstr` 上手填字段）**：装载函数脚本时先遍历未展开的原始指令，在函数内按原始静态下标 `k` 生成固定 `siteTag = 'N' + k`，再递归展开 `LOOP` 为 `LoadedInstr[]`（展开只复制 `{ instr, siteTag }`）。每个展开副本保留原始 `siteTag`，`pc` 只定位执行副本。执行 `sys_alloc` 时统一生成 `allocSiteId = buildAllocSiteId(currentFunc, currentLoadedInstr.siteTag)`（`` `${currentFunc}@${siteTag}` ``）。场景统一使用 `templates.ts` 按 5.2.1 规则计算导出的 `SITE_S2_SLOW`、`SITE_S2_FAST`、`SITE_S4_FAST`、`SITE_S4_SLOW`、`SITE_S6_BIZ` 常量（或 `getTemplateSites()`），禁止在单测和指标查询中手写站点字符串。
- **变量表、`CALL/RETURN` 与 OOM 状态恢复规则**：
  - 变量表 `localVars` 为同一 `ExecContext`（单个执行流）内各调用帧共享的句柄表；模板编写约定：**不同函数的临时句柄变量名带本函数前缀**（如 `fast_buf`、`slow_buf`），不复用同名局部句柄变量，因此嵌套 `CALL` 不会覆盖外层仍在使用的句柄。
  - `CALL func` 压入 `ctx.callFrames.push({ func: ctx.currentFunc, returnPc: ctx.pc + 1 })`，切换 `currentFunc = func`、`pc = 0`；`RETURN` 弹出栈顶帧并恢复 `currentFunc = frame.func`、`pc = frame.returnPc`（若栈已空按 `EXIT` 结束本执行流处理）。`pc` 下标始终相对当前 `currentFunc` 的扁平静态数组。
  - `MALLOC` 失败按 3.5.3 通过 `ctx.pendingOp` 保存重试参数（`retriesLeft=3`）并 `SLEEP 20`（`pc` 不前进），醒来凭 `pendingOp` 重试原申请，最多 3 次重试全败后写 `localVars[saveAs] = 0` 并 `pc += 1`。
  - **`EAGAIN` 与非阻塞脚本表达（无需通用条件跳转指令）**：`nonBlock: true` 的 `IO_READ`/`SOCK` 遇忙立即返回结果码 `-11`（EAGAIN），解释器写入 `ctx.lastSyscallResult = -11` 及可选 `localVars[saveResultAs]`，**不置 `BLOCKED`，并由解释器对该执行流自动追加一次用户态 `YIELD`**（ULT/Fiber 回各自就绪队列让出当前载体预算，KSE 让出剩余预算重排）；成功时写入实际返回值（如读取字节数）并正常 `pc += 1`。协程/异步 Fiber 模板用 `LOOP` 包住非阻塞 `SOCK`/`IO_READ` 即可实现“遇忙让出、稍后重试”的异步循环。文件 `fd` 变量与块句柄变量命名约定分开（`fd` 变量以 `fd` 开头），`fdVar` 只传 `fd` 值、`varName`/`userBufVar` 只传块句柄。

### 7.3 确定性伪随机与负载公平隔离

- 唯一随机源为 `mulberry32(seed)`（32 位 `Math.imul` 整数运算，`src/core/prng.ts`），代码全库禁止 `Math.random()`、`Date.now()`、`performance.now()` 进入内核（脚本剥注释后自动检查）。
- 外部任务到达计划 `SpawnPlanItem[]` 由场景生成器用独立 `arrivalRng` 预生成成纯数据数组，对比运行的两个 `Kernel` 实例加载同一数组。
- 每个执行流内部随机性只用自己的 `localRng`（状态 `rngState` 存于 `ExecContext`，初值由 `mixLogicalSeed(rootSeed, arrivalSeq, spawnOrdinalWithinTask)` 整数哈希派生（公式与无碰撞 `logicalTaskOrdinal` 编码见 3.3；外部主执行流 `spawnOrdinalWithinTask=0`），不使用动态分配的 `kseId`/`utid`），保证尺寸序列和内部脚本随机选择在各策略间同源；而 OOM 重试不消耗随机数。不同策略因分配准入成败不同而改变后续释放时刻与完成数属于策略的真实因果影响，不做篡改。

### 7.4 预设仿真场景（S1~S6）与留出验证场景（H-S1、H-S2，纯实验负载预设）

> 默认模拟时长 20000 tick，种子可调。`S1~S6` 的负载参数在 **D5 首轮冒烟数据产生后即提交固定 commit 冻结寿命与尺寸分布参数**，此后只调机制参数不改负载出题参数；`H-S1、H-S2` 从不参与任何调参，作为报告留出检验证据。

| 场景编号与名称 | 精确负载构成与激励参数（冻结规格） | 重点验证内容 |
| --- | --- | --- |
| **S1：全形态综合混合场景**（默认启动场景，以协同展示为主） | 混合：22% `DAEMON` 常驻服务（KLT 线程池）、18% `IO_HEAVY` 磁盘重 I/O 型（KLT/ULT/Fiber 混合）、15% `NET_SESSION` 网络会话长等型、15% `CPU_HEAVY` 计算型（含 4KB~64KB 独占整片大对象）、12% `INTERACTIVE` 交互型、12% `BATCH` 批处理、6% `REALTIME` 实时任务；常驻内核线程 `kflushd` 与 `kreclaimd`（各自带 4 片内核栈，KLT 另带 2 片用户栈） | 全形态协同运转、两级调度与切换成本、实时违约率、寿命份额伸缩（碎片指标组间差距受大对象独占片稀释属正常现象，汇报碎片胜负不用 S1 硬讲） |
| **S2：同尺寸寿命交错场景（寿命线核心实验）** | **进程/线程拓扑写死（化解 `ownerPid` 纯度隔离）**：场景启动时创建 **2 个全程不退出的长驻宿主进程 `pid = 101` 与 `pid = 102`**。每 **10 tick** 到达 1 批共 4 个任务线程：1 个慢任务 A 线程 + 3 个快任务 B 线程（严格 1:3）；**整批 1A+3B 作为一个原子批次按 `batchIndex % 2` 统一注入同一个宿主进程（同一 `ownerPid`）**（批次 0→101、批次 1→102……绝不把同批 A、B 拆到不同进程），**只用 `SPAWN_KLT` 在宿主内建 KLT 任务线程（禁用 `SPAWN_ULT`，避免 M:1 连带阻塞扭曲任务持有时长）**；持有期统一用固定 `SLEEP(holdTicks)` 定时器等待实现（唤醒时刻只由全局时钟决定，不受 CPU 抢占影响，且 KLT 阻塞不连带兄弟线程），线程跑完 `FREE` 自身块后执行 `EXIT` 退出该 KSE（宿主进程继续存活）。A 与 B 有不同 `allocSiteId`（A 在 `slow_session_work` 的 `SITE_S2_SLOW`，B 在 `fast_parse_loop` 的 `SITE_S2_FAST`）；**尺寸分布 100% 相同**：均从 `{512B, 1024B, 2048B}` 等概率各抽 1/3（全 ≤2KB 走多槽页），每线程申请 2~3 块；仅持有时间不同：A 持有 `2200~3800` tick 释放，B 持有 `60~140` tick 释放。相同种子下各组进程/线程创建序列完全一致 | **检验寿命聚簇对半满滞留的抑制**：因为 A、B 同 `ownerPid`，G1/G2（以及 G6 跨站点混填兜底）确实会把快慢块混进同一私有 Slab 页，快块死后慢块拖着整片退不掉（单测 `test_s2_g1_page_actually_mixes_lifetimes` 断言混住真实发生）；G6 能把不同站点分开到站点页；G4 按寿命区+`pageLifeClass` 分开快慢寿命块并加速整片周转 |
| **S3：多线程全形态与跨线程共享场景** | 4 虚拟核并行：① 2 个固定流水线进程（`pid=301` 内 4 个 KLT 生产者 + 4 个 KLT 消费者，另含跨进程全局命名队列 `pipe_global` 向 `pid=302` 移交共享块以演示全局共享页表解析），队列元素为 `isShared=true` 句柄缓冲（256B~1KB，所有权移交由消费者释放，走共享 Slab 页与全局 `kernelSharedPageTable`）；② 8 个 ULT（M:1，用户栈各 2 片）；③ 16 个 UCB 静态映射 4 个 LWP（M:N）；④ 32 个 Fiber 非阻塞包处理（不占独立物理栈块）；⑤ `kflushd` 后台刷盘；锁/信号量使用 `${pid}:${name}` 进程内作用域，全程 mutex 与 sem PV | 全形态模型差异、跨线程/跨进程句柄移交与共享块释放安全（共享页不搬移 + 全局共享页表无跨进程 VPN 冲突）、协程小块周转 |
| **S4：未知新负载冷启动寿命学习与“从混住到分流”场景** | 0~600 tick 常规背景（1 个普通常驻服务在跑）；tick=600 由场景初始化注入**一个全新宿主进程 `P_new`（`pid=601`，画像库无任何业务历史记录）**，内部用 `createProcess` 建宿主并**直接复用其返回的主 KSE 作为快通道代表 KSE**（主 KSE 不再另算一个空闲 KSE），只额外 `spawnKlt` 建 **1 个慢通道代表 KLT**（合计**精确 2 个代表 KSE**，均 `worldDriven=true`、不靠自由 `SLEEP` 循环决定到达）：快通道对应调用点函数 `ctx_fast`（`allocSiteId = SITE_S4_FAST`，尺寸均 `{512B, 1024B}` 各半，计划持有 `50~90` tick，每轮 **4** 块）与慢通道对应函数 `ctx_slow`（`allocSiteId = SITE_S4_SLOW`，同尺寸档，计划持有 `3500~4500` tick，每轮 **2** 块）。2 个代表 KSE（主 KSE 快通道 + 额外 1 个慢通道 KLT）各有正常 KLT 栈开销（各 4 片内核栈 + 2 片用户栈），创建后立即统一置 `state='BLOCKED'`、`blockReason='WORLD_CHANNEL'`、`blockUntilTick=-1`、`cpuId=-1` 由世界层计划事件桥驱动（不入 CPU 就绪队列），`handleHolders` 使用其合法执行流标签 `${pid}:${kseId}`。到达速率由世界层 `BatchArrivalPlan` **精确固定**：从 `t = 600` 起**每 20 tick（`emitTick = 600 + 20k`，`k = 0..969`）**准时发起 1 个快批次（4 块）与 1 个慢批次（2 块）。两者 `BehaviorTag` 均为中性（不监听 socket、名字普通，先验接近 `BT_UNKNOWN`） | **展示“真混住 → 学成后物理分流”的可测量收益**：初期快、慢调用点同为 `UNKNOWN` 进普通区，6.3 规则下 `UNKNOWN` 关闭站点聚簇第一键、硬过滤只进 `pageLifeClass='UNKNOWN'` 中性页——两者**确实同页混住**（单测断言初期存在同时含两站点块的中性页）。学成后 `ctx_fast` 判 `FAST` 进快区 `FAST` 页，`ctx_slow` 靠闭环+退避超龄证据判 `SLOW` 进慢区 `SLOW` 页（新申请进对应寿命区同寿命页；**旧中性页里的块不跨区搬槽**，靠快块短命先释放、慢块到期释放后整片腾空按 `poolMode` 归还）——`meanStrandedBytes`、`retainedPagePermille`、`strandedByteTicksPerFreedBlock` 与 `slabPagesRecycled` 相比 **A1（关闭全部在线学习证据的不学习对照）**出现可测量改善（与 `A4` 对比则说明 `A4` 仍正常学习寿命档、只关闭同站点细聚簇第一键，衡量的是细聚簇增量而非“学与不学”），而非只换颜色 |
| **S5：流量洪峰、DMA 钉页与公共池保卫战场景（容量线核心实验）** | 固定为 4 个长驻服务进程（`pid=401..404`，`0~3000` tick 平稳运行）；`3000~5500` tick 快寿命小槽位请求速率突增 **3 倍**（偏斜：85% 偏快小对象、15% 偏慢小对象；各组使用完全相同的进程/PID 与线程创建拓扑 fixture）；同时磁盘 I/O 延迟上调 50%，其中 **30% 磁盘读请求开启 `pinUserBuf=true`（用户接收缓冲块在 DMA 期间 `dmaPinCount` 自增、页 `pinnedSlotCount` 同步自增，IRQ1 完成计数器减回，页计数 >0 期间该页不能被选作 defrag 源或目标）**；`tick=5500` 恢复常态 | **检验零预留共享池对比固定配额**：`G3` 固定私有片配额（偏斜快区配额耗尽时即便慢区私有池大片空闲也不能借）出现准入率骤降与最终 `oomRejectCount` 上升；`G4` 零预留共享池 + 缺片按需 LRU + 半满页合并腾空，在准入率、释放块吞吐 `blocksFreedCount`、任务完成数与最终 OOM 上接受检验 |
| **S6：同代码路径寿命相位切换场景（检验在线学习与遗忘不可替代性）** | 场景启动时创建长驻服务进程（`pid=701`），用 `createProcess` 返回的**主 KSE 直接作为唯一固定代表通道 KSE**（不额外 `spawnKlt`，全进程**精确 1 个 KSE**；设 `worldDriven=true` 并立即置 `state='BLOCKED'`、`blockReason='WORLD_CHANNEL'`、`blockUntilTick=-1`、`cpuId=-1`，持正常 4 片内核栈 + 2 片用户栈）承载固定通道 `ExecContext`，全程只从**同一个静态 `allocSiteId` `SITE_S6_BIZ`**（对应函数 `biz_buf`，固定尺寸 `1024B`）申请小块；由世界层 `BatchArrivalPlan` **精确按 `emitTick = 20k`（`k = 0..999`，即 `0, 20, ..., 19980`）每 20 tick 投递 1 个业务批次、每批固定 4 个 `1024B` 块**（总 4000 块，全程平均到达率恒为 `4000/20000 = 0.2` 块/tick），**唯一改变的参数是计划持有寿命**：`refTick < 5000`（Phase I）持有 `2600~3600` tick（慢）→ `5000 <= refTick < 12000`（Phase II）持有 `60~110` tick（快）→ `refTick >= 12000`（Phase III）持有 `2600~3600` tick（慢）；通道代表 KSE 不发起其它业务 syscall、不监听 socket，到达构成三相位一致 | **检验在线学习与 32 滑窗遗忘**：同一 `allocSiteId` 静态代码聚簇（G6）无法区分新旧相位；A1（`online_profile=0` 含超龄全关，且 S6 三相位计划到达率与 syscall 构成严格恒定使 `behaviorTag` 实测不变）只依赖固定行为先验，不随寿命相位翻转；G4 在旧相位在途慢块主体排空后实现 `SLOW→FAST→SLOW` 两轮翻转（**如实记录自然排空滞后指标（`phaseFlipLag1/2/MeanTicks`），预期滞后为数千 tick 量级而非瞬时翻转**，具体数值以实测曲线为准），并靠 `pageLifeClass` 过滤避免把新相位块塞回旧相位残留半满页 |
| **H-S1：留出验证场景一（非均匀尺寸 + 时变混合寿命分布）** | 尺寸分布非均匀：`{64B:30%, 128B:25%, 256B:20%, 512B:15%, 1024B:10%}`；寿命持有区间改为连续均匀抽样：短寿过渡带 `[80, 320]`（跨 200 边界，含部分真值 NORMAL 样本，用于考察边界过渡鲁棒性）、普通 `[600, 1600]`、长寿 `[2400, 4200]`，初始权重 `(45%, 30%, 25%)`，每 4000 tick 按固定确定性整数表偏移 `(+10%/-5%/-5%) → (-5%/+10%/-5%) → (-5%/-5%/+10%)` 循环；来源混合 **6 个不同 `allocSiteId`**，同样放在 **2 个固定长驻宿主进程（每批/每窗口按固定规则整组投放到同一宿主 pid）** 内运行（固定 PID 拓扑，防 `ownerPid` 隔离意外抹平跨寿命混页） | 检验 H1~H3 在未调过参的非均匀尺寸分布与漂移寿命分布上是否依然成立（报告如实呈现，赢了或局部没赢都如实分析） |
| **H-S2：留出验证场景二（高共享比例 + 非典型寿命区间 + 混合 I/O）** | 申请对象中 **25% `isShared=true`**（共享队列所有权移交模式，`mappingScope='KERNEL_SHARED'` 走全局共享页表）；寿命持有区间故意跨在分档边界两侧构造跨档混合样本（考察跨阈值混合分布下的稳健性，而非把同一真值类判错）：偏快侧 `[110, 270]`（≤200 部分真值属 FAST、>200 部分真值属 NORMAL）与偏慢侧 `[1500, 2600]`（跨 2000 阈值两侧）；同时叠加 50% 磁盘 I/O 与 50% 网络长等混合负载，到达强度呈周期脉冲（每 2500 tick 一次强度翻倍持续 500 tick） | 检验模型在非典型寿命区间、高句柄移交释放比例与全局共享映射下的稳健性与边界 |

---

> **S4/S6 到达率实现约束（禁止用 `SLEEP 20` 循环凑周期）**：每条 `MALLOC` 指令执行、CPU 抢占/调度延迟、`kernelDebtTicks` 与 OOM 20 tick 重试都会使 KLT 脚本循环的实际周期间隔变成 `20 + 本批执行开销 + 调度延误`（≥23~25 tick 起），无法实现精确每 20 tick 到达。因此 S4、S6 统一由下面的世界层 `BatchArrivalPlan` 产生逻辑申请批次，工作通道代表 KSE 只提供固定 `ownerPid`、合法持有者标签与共享变量表，不自行跑申请循环。

### 7.4.1 世界层固定批次到达计划 `BatchArrivalPlan` 与自然释放规范（S4/S6 专用，跨策略完全同源）

1. **预生成纯数据计划**：场景生成器在 `t=0` 前一次性生成 `batchArrivalPlan: PlannedBatch[]`（纯数据数组，所有策略组与种子内各实例加载完全相同的数组）：
   ```ts
   interface PlannedBatchItem {
     itemKey: string;              // 唯一键 `${emitTick}:${channelTag}:${indexInBatch}`
     logicalTaskOrdinal: number;   // 世界层计划器预分配负整数：-1, -2, -3, …（与脚本侧 arrivalSeq*1048576+offset 的非负整数严格数学不相交）
     siteCallOrdinalInTask: number;// 该逻辑通道内本 allocSiteId 的第几次逻辑 MALLOC（0,1,2... 计划预编号）
     varName: string;              // 通道变量槽名：S4 快批 'b0'..'b3'、慢批 's0'..'s1'；S6 'b0'..'b3'
     sizeBytes: number;            // 预抽尺寸（S4 独立 planSizeRng 抽 {512,1024}；S6 固定 1024），所有组一致
     plannedHoldTicks: number;     // 由纯函数 computePlannedHoldTicks(..., refTick=emitTick, ...) 预计算，所有组一致
   }
   interface PlannedBatch {
     emitTick: number;             // S4: 600+20k (k=0..969)；S6: 20k (k=0..999)
     pid: number;                  // S4: 601；S6: 701
     allocSiteId: string;          // 直接用导出常量 SITE_S4_FAST / SITE_S4_SLOW / SITE_S6_BIZ（无嵌套反引号）
     items: PlannedBatchItem[];    // S4 快批 4 项、慢批 2 项；S6 每批 4 项
   }
   ```
   计划生成只消耗独立的 `planSizeRng` 与无状态 `computePlannedHoldTicks`，绝不消耗外部 `arrivalRng` 或任何 `localRng`。
2. **固定逻辑执行通道（复用主 KSE、精确 KSE 数量与普通调度完全隔离）**：S4 用 `createProcess` 创建 `pid=601` 后，**直接复用返回的主 KSE 作为快通道代表 KSE**，只额外 `spawnKlt` 创建 **1 个慢通道代表 KLT**，全进程代表 KSE **精确为 2 个**（绝不出现“默认主 KSE + 2 个 KLT = 3 个 KSE”的偏差）；S6 用 `createProcess` 创建 `pid=701` 后，**直接复用返回的主 KSE 作为唯一代表通道**，不再额外 `spawnKlt`，全进程 KSE **精确为 1 个**。这些代表 KSE 各占正常 4 片内核栈 + 2 片用户栈（保持固定栈拓扑），均标 `worldDriven=true` 并在创建后立即由总装层固定置为 **`state = 'BLOCKED'`、`blockReason = 'WORLD_CHANNEL'`、`blockUntilTick = -1`（永不定时唤醒）、`cpuId = -1`**，**从不加入 CPU 就绪队列**：普通调度器只从 `state === 'READY'` 的就绪队列挑任务，天然永远挑不到它，不占用 CPU 时间片、不产生 `contextSwitchCount`、不在 CPU 状态条上伪装成占用某核运行；定时器唤醒阶段也跳过 `blockReason === 'WORLD_CHANNEL'` 项（`blockUntilTick=-1` 双保险）。它的 `execContext` 只由世界层计划事件桥同步使用（提供 `ctx.localVars` 变量表和合法持有者标签 `holderTag = ${pid}:${kseId}`）。**世界层逻辑任务的 OOM 重试状态绝不写进共享 `ctx.pendingOp`**，而是保存在每个逻辑任务对象自己身上，同批并发逻辑申请即使同时 OOM 也不会互相覆盖重试参数。
3. **精确 tick 投递与独立重试队列（世界层宏任务，不进 KLT `SLEEP`）**：内核在 3.4 第 1 阶段按固定子顺序处理：
   - ② **计划批次投递**：对每个 `batch.emitTick === tick` 的批次，按 `items` 数组顺序为每个 `item` 创建独立逻辑任务对象 `WorldAllocTask { item, retriesLeft: 3, nextAttemptTick: tick, firstAttemptDone: false }` 并推入 `worldAllocPending` 列表；**每个逻辑 MALLOC 宏计数器（`admissionRatePermille` 分母）在此处 +1（只计一次，重试不重复加分母）**。随后立即对本轮新投递的任务按顺序发起首次尝试（首次尝试全局 tick 严格等于 `emitTick`，不受 CPU 核数、调度算法、其它 KSE 债务影响）。
   - ③ **到期重试处理**：对 `worldAllocPending` 中 `nextAttemptTick === tick` 且 `firstAttemptDone === true` 的存量任务按列表顺序重试（与本轮新投递分开批次遍历，防止遍历中追加导致顺序漂移）。
   - 单次尝试调用内部桥 `execWorldLogicalAlloc(pid, channelKseId, item, tick)`：内部构造 `KernelAllocRequest`（`pid`、`kseId=channelKseId`、`creatorUtid=null`、`sizeBytes=item.sizeBytes`、`isShared=false`、`isKernelOwned=false`、`isKernelStack=false`、`channel='BUSINESS'`、`allocSiteId=批次固定 allocSiteId`、`anchor=null`、`tick`）调 `memory.sysAlloc` 前必须按固定顺序执行 `bridgeCallKey = { logicalTaskOrdinal: item.logicalTaskOrdinal, siteCallOrdinalInTask: item.siteCallOrdinalInTask, refTick: batch.emitTick };` 并用 `try/finally` 包裹调用（供 `MemoryDeps.getCurrentAllocCallOrdinals(siteId)` 在 `sysAlloc` 执行期间读取该 `bridgeCallKey`）：`let outcome: AllocOutcome; try { outcome = memory.sysAlloc(req, { skipKseDebtCharge: true }); } finally { bridgeCallKey = null; }`。**必须先设上下文再调 `sysAlloc`，且无论内部是否抛异常都在 `finally` 中把 `bridgeCallKey` 清空为 `null`**（绝不让旧序号残留到下一笔普通脚本申请导致 G5 查错隐藏计划；普通脚本申请时 `bridgeCallKey === null`，回退读当前脚本 `ExecContext` 的序号字段）。`sys_alloc` 底层单次失败已自动累加 `initialStarveCount` 系列，此处不重复加；`skipKseDebtCharge: true` 告诉 6.4 同步救急整理不要给代表 KSE 累加 `kernelDebtTicks`，整理成本直接计入 `kernelDebtTicksTotal` 与 `compactCpuTicksSpent`。下文成败分支判断统一读本次返回值 `outcome.ok`。
     - **若 `ok === true`**：把 `blockId` 写入 `channelCtx.localVars.set(item.varName, blockId)`（`BlockRecord.handleHolders` 由创建流程写为 `{${pid}:${channelKseId}}`）；以**实际成功分配时刻 `allocTick = tick`** 为起点登记自然释放定时项，到期 tick 为 **`plannedFreeTick = allocTick + item.plannedHoldTicks`**（中途 OOM 重试过则以真正成功那次 `allocTick` 起算，实际持有期精确等于 `plannedHoldTicks`）；任务从 `worldAllocPending` 移除，不再重试。（Oracle 序号桥上下文 `bridgeCallKey` 已在上方 `try/finally` 包裹段中于调用前设置、调用后清空。）
     - **若 `ok === false`**：若 `retriesLeft > 0`，令 `retriesLeft -= 1`、标 `firstAttemptDone = true`、设 `nextAttemptTick = tick + 20` 保留在重试列表；若 `retriesLeft === 0`（首次 + 3 次重试共 4 次全败），调用 `memory.recordMacroOomReject(item.sizeBytes)`（由 03 统一累加 `oomRejectCount` 及 Small/Big）并把任务从列表移除（对应 `admissionRatePermille` 分子不加分）。该任务无论最终成败，**都绝不推迟或取消后续 `emitTick` 的计划批次投递**。
4. **自然到期定时器存储与安全释放流程**：定时表用桶结构 `naturalFreeByTick: Map<number, NaturalFreeEntry[]>`（每桶内按入队单调序号 `seq` 升序处理，O(到期项数) 取出）：
   ```ts
   interface NaturalFreeEntry {
     blockId: number;
     holderTag: string;            // `${pid}:${channelKseId}`
     ctx: ExecContext;             // 对应通道代表 KSE 的 execContext（读写其 localVars）
     varName: string;
     seq: number;                  // 全局单调入队序号，保证同 tick 处理顺序确定
   }
   ```
   在 tick 第 1 阶段子顺序 **①（最先处理，先于本 tick 新批次到达）**取出 `naturalFreeByTick.get(tick)` 并从 Map 删除该键，按 `seq` 升序对每项执行：
   - 查 `b = getBlock(entry.blockId)`。若 `b && !b.freed && b.handleHolders.has(entry.holderTag)`（仍是本通道合法持有的未释放块）：调用 `IMemoryManager.releaseNaturalByTimer(entry.blockId, entry.holderTag, tick)`（内部以 `reason='TIMER_FREE'` 复用 `freeBlockInternal`，成功返回 `true` 并自动 `blocksFreedCount++`、发一次 `reason='TIMER_FREE'` 的 `FREE` 事件进入滑窗学习；**不经过用户 `sysFree` 权限入口，绝不累加 `invalidFreeCount`**）。若返回 `false`（唯一剩余原因是极端情况下块被外部并发 DMA 临时钉住 `dmaPinCount > 0`）：本项**不改标签、不清变量、不置 `pendingExitReclaim`**，把原 `entry` 赋一个新的全局单调递增 `seq` 并重新插入 `tick + 20` 桶（同桶内严格按 `seq` 升序处理，顺序完全确定）。
   - 若块已不存在 / 已 `freed` / 已被 `PUSH_Q` 或句柄移交改为他人持有（`!b.handleHolders.has(entry.holderTag)`）：**不调用任何释放函数、不增加 `invalidFreeCount`**，仅注销本定时项。
   - **变量槽安全清理（独立于释放动作最后执行）**：仅当 `entry.ctx.localVars.get(entry.varName) === entry.blockId` 时执行 `entry.ctx.localVars.set(entry.varName, 0)`；若该变量槽已被后续新块句柄覆盖（值不等于本 `blockId`），**绝不清零**（从而绝不误删第 2 轮刚写进 `'b0'` 的新块句柄）。对于刚重新排入 `tick+20` 的钉住未释放项，跳过本次清变量。
5. **跨策略一致性与诚实口径**：G1/G2/G3/G6/G4/A1–A5 与 G5 使用**同一份 `batchArrivalPlan`、同一份 `computePlannedHoldTicks` 计划寿命序列与同一套自然释放到期规则**；策略之间只有物理选区/回收干预不同导致的 OOM 重试与成功分配时刻 `allocTick` 差异。G5 的 `oracleLookup` 对同一 `(logicalTaskOrdinal, allocSiteId, siteCallOrdinalInTask)` 读到的 `plannedHoldTicks` 与自然到期表使用的值**严格相等**（若 OOM 延迟了 `allocTick`，G5 标签仍是 `plannedHoldTicks` 对应的意图档，与实际持有期一致）。`test_s4_s6_fixed_arrival_rate` 断言的是**逻辑申请批次的首次发起 tick 严格等于计划 `emitTick`、相邻批次间隔严格 20 tick、每个 `emitTick` 批次数严格为计划值**（不要求 OOM 后的最终成功分配 tick 相等，重试时刻不同属策略干预真实效应，如实说明）。S4/S6 的通道代表 KSE 被调度器完全隔离（不占 CPU、无用户态 burst 推进、不发起磁盘/网络阻塞，计划桥也不伪造额外行为标签），因此实测宏观画像特征稳定满足中性条件：无 socket 监听、`avgCpuBurstTicks` 极低、`diskIoBlockedPermille` 与 `netBlockedPermille` 为低值，**预期实测 `behaviorTag === 'BT_UNKNOWN'`（中性先验 333/334/333）且在三相位间恒定不变**（S4 正好符合“两者 `BehaviorTag` 均为中性、先验接近 `BT_UNKNOWN`”的原设定；S6 中 `test_a1_disables_all_online_evidence` 显式断言实测 `behaviorTag` 恒为 `'BT_UNKNOWN'`，不误设为 `BT_CPU_SUSTAINED`）。另外哈希 `computePlannedHoldTicks` 输入负整数序号时在混合前用 `logicalTaskOrdinal | 0` 转 32 位整数，负号域完全确定。

---

## 8. 实验矩阵、统计指标与可复现性验证

> 所有实验在 Node.js 无头模式下运行与桌面软件完全相同的 `src/core/` 引擎代码。

### 8.0 可证伪研究假设（不是“必须赢”的行政硬门禁）

本方案把机制效果表述为**用数据检验的可证伪假设**，而不是工程 DoD 强制达标线：
- **H1（寿命聚簇减碎片）**：在 S2 同尺寸寿命交错负载下，G4 相比无寿命分流的 G1/G2 能降低半满页滞留、平均滞留字节与单位释放块滞留时间代价。
- **H2（零预留共享防静态配额浪费）**：在偏斜洪峰负载（S5）下，在寿命推断与聚簇规则相同的前提下，零预留共享 FreePool（G4）相比固定配额私有池（G3）能提高申请准入率、完成任务吞吐并减少 OOM。
- **H3（寿命学习的增量与再学习能力）**：① 寿命选区相比纯代码站点聚簇（G6_SITE_ONLY）有额外或差异化收益；② 在同一 `allocSiteId` 寿命相位切换（S6）下，带滑窗学习的在线学习模块（对比消融 A1）能跟踪寿命标签翻转。
- **H4（区域粒度合理区间）**：寿命区数 K=3 相比 K=2 或 K=5 在多数负载下处于碎片与分配误差之间较优的折中点（若数据不支持，如实报告最优 K 随负载变化的规律）。
- **诚实汇报承诺**：H-S1、H-S2 作为冻结后从不参与调参的留出验证集，报告和 PPT 如实报告其指标（即使某组在个别指标上未占优，也分析作用边界，不篡改负载参数或隐藏负结果）。

### 8.1 主对比组与消融实验矩阵

#### 主对比组（与 6.5 节预设一一对应）

| 组别 | 策略名称 | 片池空间组织方式 | 寿命/聚簇机制 | 回答的问题 |
| --- | --- | --- | --- | --- |
| `G1_FF` | First-Fit 首次适应 | 统一公共片/槽池（占用标 `owner=-2`），同样 6 档槽尺寸，按最低 PFN 首次可用（`compaction=0`、`anchor_bind=1`） | 无寿命、无站点聚簇 | 传统首次形式逻辑基线 |
| `G2_BF` | Best-Fit 最佳适应 | 统一公共片/槽池（占用标 `owner=-2`），同样 6 档槽尺寸，优先填最满未满页（最小剩余槽，平分最小 PFN）（`compaction=0`、`anchor_bind=1`） | 无寿命、无站点聚簇 | 传统强装填基线（即使爱填满页，同尺寸下仍混寿命） |
| `G3_FQ` | **固定配额寿命三区** | **每区固定业务私有片配额（K=3 为 1365/1366/1365），业务私有空闲片不跨区用于业务分配（仅基础设施栈临时借用、按原池归还），业务私有片耗尽即 OOM** | **寿命推断、选区、上下文聚簇与合并腾空全部与 G4 完全一致（唯一差别是固定私有池 vs 零预留公共池）** | **单因子检验零预留共享片池的价值（对应 H2）** |
| `G6_SITE_ONLY` | 纯代码站点聚簇（无寿命分区） | 零预留共享一个公共 FreePool，占用标 `owner=-2`（无寿命区边界） | 走 6.5 独立三步伪代码：`allocSiteId` 聚簇优先、无同站页时全局跨寿命混填；开启全局兼容页合并腾空 | 隔离“静态按代码行分堆”与“寿命推断分区”的各自贡献（对应 H3①） |
| `G4_OURS` | **本方案（零预留共享片池 + 寿命标签区 + 5 开关全开）** | 零预留统一公共 FreePool，用多少领多少、整片腾空立即还池 | Monitor 行为观测 + 32 滑窗在线学习 + 寿命区边界聚簇 + 合并腾空 | 完整主方案 |
| `G5_ORACLE`（展示名 Oracle-Life） | 先知意图寿命档路由参考（非理论上界，仅无头实验） | 同 G4 片池模型 | 读取世界层预抽的计划持有寿命档作为路由输入（见 6.5） | 实验图中灰色虚线参考，UI 不可选 |

#### 分层因果分解配对链（区分严格单开关消融与策略组合归因）

- **严格单因子对照（每次只差一个因子）**：① **`G4_OURS` vs `A1..A5`**：只差对应一个布尔开关（真正单开关消融）；② **`G4_OURS` vs `G3_FQ`**：推断、`selectZone` 选区、上下文聚簇与合并腾空逻辑全同，只差“零预留公共池 vs 固定私有配额池”（验证容量治理线 H2）。
- **机制组合分解对比（诚实不称单因子）**：
  - **排除整理混杂后的寿命策略组合效果**：比较 **`A5_NO_COMPACT` vs `G1_FF` / `G2_BF`**——三者 `enable_compaction` 全为 0（都不做合并腾空）、都共享全局容量与缺片页缓存 LRU（`anchor_bind=1`）。`A5` 包含“寿命推断 + 寿命选区 + 寿命档过滤/上下文聚簇”的**组合**，与 G1/G2 的差别是这个策略组合整体而非单一开关；若 `A5` 在无整理时依然比 G1/G2 滞留更低且准入率/释放吞吐不差，即可证明收益不是靠整理“擦屁股”。
  - **整理机制的净收益与代价**：比较 **`G4_OURS` vs `A5_NO_COMPACT`**（严格单开关，只差合并腾空），同时报告 `movedSlots` 与 `compactCpuTicksSpent` 成本。
  - **寿命分区+学习组合相对纯站点聚簇的差异**：比较 **`G4_OURS` vs `G6_SITE_ONLY`**——两者共享公共池、都开 `compaction`，但除寿命区边界与在线寿命学习外，`pageLifeClass` 过滤和跨站点兜底范围也不同，因此它检验的是“寿命分区与学习机制组合”相对“纯静态代码行聚簇组合”的差异（若需进一步细拆，报告附注说明各组成项在 6.5 真值表中的取值）。总矩阵 `G4 vs G1/G2` 作为综合基线参考。

#### G4 机制消融组（每次只关一个开关，其余保持与 G4 相同）

| 编号 | 改动 | 检验的机制作用 |
| --- | --- | --- |
| `A1_NO_PROFILE` | `enable_online_profile = 0` | **关闭全部在线学习证据（滑窗样本与超龄权重全关，只剩 `behaviorTag` 静态先验）**，检验在线历史学习对相位切换（S6）与新负载冷启动（S4）的不可替代性 |
| `A2_NO_BEHAV` | `enable_behavior_trace = 0` | 检验宏观行为先验与冷启动试探对早期阶段的影响 |
| `A3_NO_ANCHOR` | `enable_anchor_bind = 0` | 检验内核页缓存锚点依附与压力回收对 FreePool 救急的贡献 |
| `A4_NO_CLUSTER` | `enable_context_cluster = 0` | 关闭 6.3 第一键（同寿命区内也不优先同 `allocSiteId` 聚簇，只按寿命区共享页填满优先），检验上下文细聚簇的增量贡献 |
| `A5_NO_COMPACT` | `enable_compaction = 0` | 关闭半满页合并腾空，检验合并腾空在缓解半满滞留与 OOM 中的收益及其 CPU 成本权衡 |

#### 区域粒度（K）敏感性对比实验（对应 H4）

固定 G4 底座，只改寿命标签区数组配置为 `K=2`、`K=3`、`K=5`（选区打分矩阵与 `neutralScorePermille` 按 4.3/6.2 对应 K 配置），在场景 `S1, S2, S5` 上各跑 30 种子，对比半满页滞留、尺寸取整浪费、准入吞吐与整片周转率，客观分析 K=3 是否处于较优折中。

#### 进程/线程全形态专项实验（固定 G4 策略，验证全形态真实性）

- `T1`：固定总执行流数为 **16 个**并明确 fixture（**进程主 KSE 直接兼任第 1 个执行流载体，不额外多算主 KSE**），采用 4 种承载方式各跑 30 种子（一半重 I/O 一半计算负载）：

  | 承载方式 | 精确实体 fixture | 内核栈物理片数（4片/每 KSE） | 用户栈物理片数（2片/用户线程，Fiber 为 0） | 总栈物理片数 |
| --- | --- | --- | --- | --- |
| 全 KLT（16 个 KSE） | 1 主 KSE + 15 个 KLT，合计 **16 个 KSE** | **64 片** | **32 片**（16 × 2 片；**KLT 有独立用户栈**，不用内核栈跑用户态） | **96 片** |
  | 全 ULT（M:1，16 个 UCB） | 1 个进程主 KSE 作唯一宿主载体（T1 fixture 指定纯载体不另持用户栈），承载全部 16 个 ULT，合计 **1 个 KSE + 16 个 UCB** | **4 片** | **32 片**（16 UCB × 2 片） | **36 片** |
| LWP（M:N，16 个 UCB 静态映射 4 LWP） | 4 个 LWP 载体（第 1 个由进程主 KSE 兼任，共 **4 个 KSE**）+ 16 个 UCB | **16 片** | **32 片**（16 UCB 各持 2 片用户栈；LWP 载体自身不额外重复分配用户栈） | **48 片** |
| Fiber（16 个协程） | 1 个宿主 KSE 承载全部 16 个 Fiber（`userStackBlockId=0` 共享载体栈的简化约定），合计 **1 个 KSE + 16 个 Fiber** | **4 片** | **0 片**（不单独分配用户栈块） | **4 片** |

  > **T1 用户栈精确计数口径**：KLT 组 16 个 `KLT` 实体（主 KSE 直接作为第 1 个 KLT 建模）各 2 片共 32 片；ULT/LWP 组的 16 个 UCB 各 2 片共 32 片（其中纯载体 KSE 不另加用户栈）；Fiber 共享载体栈为 0 片。四组总栈片数精确为 **96 / 36 / 48 / 4 片**。

  对比指标：**内核栈占用物理片数（64/4/16/4 片）**、用户栈占用物理片数（32/32/32/0 片）、总栈物理片数（**96/36/48/4 片**）、内核切换次数 vs 用户态/协程切换次数、连带阻塞停滞 tick 数 `carrierBlockCascadeTicks`、任务总完成时间与完成批次数。PPT 汇报栈内存开销时把三个口径列全，避免把内核栈片数和总栈片数混为一谈。
- `T2`：重 I/O、网络会话、计算密集、交互型混合负载下切换内核调度算法 **`RR` / `PRIORITY`**（MLFQ 已默认砍除，只跑这两组）→ 对比响应延迟、实时任务违约数与磁盘/网络阻塞画像差异。
- `T3`：M:N LWP 模型下对比**静态映射比例 `M=16, N=2` 与 `M=16, N=4`**（动态重绑定已按砍单表默认不实现）→ 对比 LWP 内核栈总片数（8 片 vs 16 片）与单 LWP 阻塞下的就绪 UCB 连带停滞时间 `carrierBlockCascadeTicks`（N 越小越省内核栈但连带越重，展示真实权衡曲线）。

### 8.2 页片池模型下的统计指标与配对防偏差规则

> 纯分页离散页表模型下**不使用物理连续段外部碎片指标**。为杜绝“G3 拒绝更多申请 → 放进来的块少 → 碎片指标反而显得低（少干活显得干净）”的准入偏差，**任何碎片化指标在报告表格和图里必须与准入率/完成吞吐成对出现**。所有场景的正式横向对比统一固定模拟时长 **`T = 20000` tick**（相同时间积分窗口）。

1. **容量线主指标（防准入偏差配对指标群）**：
   - **申请准入率 `admissionRatePermille`** = `floor(最终成功拿到有效块句柄的 MALLOC 宏指令请求数 * 1000 / 发起的 MALLOC 宏指令总数)`（固定重试不重复加分母，按每个 MALLOC 宏指令最终成败计算；世界层 S4/S6 逻辑任务按计划投递时计 1 次分母、最终成功才计分子，规则与普通脚本 `MALLOC` 完全一致）。**分母只统计已实际发起的 MALLOC 宏请求**（脚本已执行到的 `MALLOC` + 世界层已投递的逻辑 MALLOC）：仍在 `pendingSpawnQueue` 排队、尚未生成执行流的任务**尚未进入分母**；为避免“把大量任务堵在创建前队列里从而显得准入率高”，必须同时成对报告 `spawnPendingAtEnd` 与 `spawnStarveRetryTicks`。
   - **OOM 两级计数（口径全局唯一）**：`initialStarveCount`（含 `initialStarveSmall`、`initialStarveBig`）为底层 `sys_alloc` **每次调用返回失败**的累计次数（含后来重试成功的，反映瞬时受挫程度）；`oomRejectCount`（含 `oomRejectSmall`、`oomRejectBig`）**仅统计普通脚本 `pendingOp` 或世界层 `WorldAllocTask` 在完成首次尝试 + 固定 3 次重试共 4 次后仍全部失败、最终放弃申请（脚本写 `saveAs=0`、世界任务注销）的 MALLOC 宏请求次数**（6.4 `sysAlloc` 单次失败返回处绝不直接累加 `oomRejectCount`；两种执行器共用同一阈值与计数器，普通脚本不重复计世界任务）。
   - **确定性吞吐指标（替代模糊的“业务批次反推”）**：
     - `completedTaskCount`：正常执行 `EXIT` 结束的任务执行流数量（按 `SPAWN`/进程主执行流逐个计数，不重复计）。
      - **`blocksFreedCount`（业务正常释放块数）**：由用户 `sys_free` 或世界层 `TIMER_FREE` 成功释放的块累计数（含 `TIMER_FREE`；跨线程移交块只在最终消费者释放时计 **1** 次，`PUSH_Q`/`POP_Q` 移交不计；`EXIT_RECLAIM`、`CACHE_LRU`、`ANCHOR_CLOSE` 等内核兜底或策略回收**不计入**，天然无跨进程归属歧义，也无需向策略层发送任何业务批次提示）。
   - **公共空闲片池水位指标**：`freePoolFrames`、`avgFreePoolPermille`（每 `SAMPLE_STRIDE = 16` tick 采样 `freePoolFrames*1000/4096` 取整数均值）、`poolEmptyTimePermille`（采样点中 `freePoolFrames == 0` 的样本占比，G3 模式恒接近 1000 属预期私有池切分现象，容量对比主看各区私有空闲与准入吞吐）。
2. **碎片线主指标（均配准入率与释放/吞吐指标报告）**：
   - **平均滞留字节 `meanStrandedBytes`**：某时刻碎片滞留字节定义为 **`strandedBytes(t) = nonSharedEmptySlotBytes(t) + bigTailWasteBytes(t)`**（**非共享 Slab 页**空槽字节 + 独占片尾页未用字节，与 `retainedPagePermille` 口径一致排除共享 Slab 页；注意 4.2 字节守恒式中的 `emptySlotBytes` 包含**全部**非空 Slab 页含共享页以保证凑满 16MB，两者范围用途不同不可混用）。每 `SAMPLE_STRIDE = 16` tick 采样一次累加 `sumStrandedSampledBytes`，采样点数 `sampleCount`，则 `meanStrandedBytes = floor(sumStrandedSampledBytes / max(1, sampleCount))`（时间平均被困字节数，单位字节，不随模拟总时长膨胀）。
   - **单位释放块滞留时间积分 `strandedByteTicksPerFreedBlock`**：**`Math.floor(sumStrandedSampledBytes * SAMPLE_STRIDE / max(1, blocksFreedCount))`**（`SAMPLE_STRIDE` 固定常量 16）。量纲为**字节·tick / 正常释放块**——乘回采样步长近似滞留字节的时间积分（改采样步长数值不漂移）。在固定时长 `T=20000` 下，它与吞吐（`blocksFreedCount`）配对消除“少放块显干净”偏差；注意它与 `meanStrandedBytes` **不保持单调等价**（不同策略释放块数不同会使比值排序与均值排序不同），报告中两者同时列出供交叉解读。
   - **半满滞留页片比例 `retainedPagePermille`（辅助指标）**：当前非空**非共享** Slab 页中 `liveSlots <= floor(totalSlots/2)` 的页数占比。
   - **页内滞留浪费率 `strandedWastePermille`**：各采样点 `floor(strandedBytes(t) * 1000 / 16777216)` 的整数平均（固定 16MB 分母）。
   - **槽内尺寸取整碎片 `sizeRoundingWasteBytes`**：期末时刻瞬时 `Σ (slotSize - sizeBytes)`（仅作内存构成辅助展示；时间均值对比用 `meanStrandedBytes`）。
   - **Slab 整片腾空周转率**：`slabPagesRecycled`（Slab 页由非空变为完全腾空并退出占用态的次数：G4/A* 归还公共 `FreePool`，G3 归还本区私有空闲池，G1/G2/G6 归还公共 `FreePool`）与 `floor(slabPagesRecycled * 1000 / max(1, durationTicks))`；另单列 `pageRecycleCount`（实际归还**公共 FreePool** 的物理页次数，含大对象/栈/缓存独占片回池，与 `slabPagesRecycled` 不重复定义）。
3. **寿命学习、相位跟踪与开销指标**：
   - **相位翻转滞后（严格由无头评测外层离线计算，绝不传入 `policy/`）**：由 `tools/run_experiments.ts` 在仿真推进时**每 1 tick** 调用只读接口 `policy.getEstimateForContext(SITE_S6_BIZ, false, false, tick).lifeClass`（连同 `behaviorTag` 一并记录供核查）存成数组，仿真结束后由评测脚本按**标准答案表**（`t_switch = 5000` 目标 `'FAST'`、`t_switch = 12000` 目标 `'SLOW'`，此表只存在于评测脚本）离线查找每个 `t_switch` 之后**首次连续 100 个 tick（含起止共 100 个采样点）均为目标档**的首个时刻 `t_stable`，计算 `lag = t_stable - t_switch`；若到 `t=20000` 结束未出现满足条件区间则记 `-1`。字段 `phaseFlipLag1Ticks`（第一次）、`phaseFlipLag2Ticks`（第二次）、`phaseFlipLagMeanTicks`（两次有效值均值向下取整，仅一次有效取该次，均无有效值或非相位场景记 `-1`）。
   - 其余开销与全形态指标：`movedSlots`、`compactCpuTicksSpent`（恒等于 `2 * movedSlots`）、`contextSwitchCount`、`ultSwitchCount`、`kernelDebtTicksTotal`、`carrierBlockCascadeTicks`、`crossThreadFreeCount`、`interruptCount`、`deadlineMissCount`、`abnormalLockExitCount`、`invalidFreeCount`、`invalidLockOpCount`（非持有者 `UNLOCK` 等非法锁操作次数）、`kernelStackPagesUsed`（期末存活 `isKernelStack` 内核栈块 `pfns.length` 之和）、`kernelSharedPageCount`、`busyFreeCount`（因 DMA 钉住拒绝释放或入队的次数），以及本轮补齐的 3 个栈/派生队列指标（全部为期末瞬时值或累计整数值）：
     - **`stackPagesInInfrastructurePool`**：期末所有 `stackBlockIds` 中未 `freed` 栈块（内核栈 + 用户栈）的 `pfns.length` 之和（G3 下严格等于 `Σ_z |infrastructureInUsePfns(z)|`；G4/A* 下等于 `fallbackZoneId` 区中存活栈页数；G1/G2/G6 下等于 `owner=-2` 占用片中的栈页片数，三种 `poolMode` 由同一求和口径得出）；
     - **`spawnStarveRetryTicks`**：外部 `pendingSpawnQueue` 或脚本 `SPAWN_STACK_RETRY` 每次因栈片不足而推迟一次 20 tick 重试时累加 `20` 的累计 tick 数（各策略同重试间隔，反映创建饥饿总代价）；
     - **`spawnPendingAtEnd`**：仿真结束时刻 `pendingSpawnQueue` 中尚未完成创建的任务项数 + 仍处 `SPAWN_STACK_RETRY` 且 `remaining > 0` 的执行流数（尚未进入 `admissionRatePermille` 分母的排队压力直接可见）。

### 8.3 跑批规模（默认已砍 MLFQ，精确核算 **2310 局**；若加回 MLFQ 则为 2340 局）、并行执行与自动产出文件

- 正式跑批固定 **30 个种子**（`seed = 2026001 .. 2026030`），矩阵配置存 `experiments/default_matrix.json`。`run_experiments.ts` 启动时根据配置数组展开任务列表并**断言任务数组长度与计划局数相等**后打印。若按 13.2 规则触发降种子至 **20**（`seed = 2026001 .. 2026020`），各子矩阵按同一公式展开，精确总局数为 **1540 局**（`600 + 200 + 400 + 120 + 60 + 160 = 1540`）；一旦启用 20 种子口径，PPT 与报告所有“30 种子 / 2310 局”字样必须同步改为“20 种子 / 1540 局”。
- 精确局数逐项核对：

  | 实验子矩阵 | 组合乘积 | 精确局数 |
  | --- | --- | --- |
  | 主对比（G1, G2, G3, G6, G4 共 **5 组**）× 主场景（**S1, S2, S3, S4, S5, S6 共 6 个**；补入 S4 使 S4 及消融 A1–A5 在 S4 上全部拥有对应的 G4 与主组基线）× 30 种子 | `5 × 6 × 30` | **900** |
  | 留出验证（同样 5 组）× 留出场景（H-S1, H-S2 共 **2 个**）× 30 种子 | `5 × 2 × 30` | **300** |
  | G4 消融（A1..A5 共 **5 组**）× 消融场景（S2, S4, S5, S6 共 **4 个**）× 30 种子 | `5 × 4 × 30` | **600** |
  | K 敏感性补跑（仅补 **K=2 与 K=5** 两组，K=3 复用主对比中 G4 对应数据）× 场景（S1, S2, S5 共 **3 个**）× 30 种子 | `2 × 3 × 30` | **180** |
  | Oracle-Life 参考（G5 共 **1 组**）× 场景（S2, S5, S6 共 **3 个**）× 30 种子 | `1 × 3 × 30` | **90** |
  | 全形态专项 T1（**4** 承载方式 × 30 = 120）+ T2（**2** 调度算法 `RR/PRIORITY` × 30 = 60）+ T3（**2** 静态 N 比例 `N=2/N=4` × 30 = 60） | `120 + 60 + 60` | **240** |
  | **总计**（默认已砍 MLFQ） | — | **2310 局**（若日后加回 MLFQ，则 T2 多 30 局，总计 2340 局） |

- **运行性能与并行策略（不做拍脑袋耗时承诺）**：
  - 在 D5 首次冒烟时实测单局平均耗时（取决于任务数与解释器开销），据此在 D6 确定全量跑法；
  - `tools/run_experiments.ts`（04 编写；03 提供指标口径）使用 Node **`worker_threads` 并行池**（默认 `--workers` 为 `min(8, max(1, os.cpus().length - 1))`，可命令行覆盖）：每个 worker 内部独立 `new Kernel(...)` 跑单个种子（零共享可变状态），返回该行指标记录；
  - **多线程结果字节级可复现**：主线程收齐全部结果后，统一按 `(groupId, scenarioId, seed)` 字典序排序再写入 CSV/MD/SVG，因此无论 worker 完成先后顺序如何，输出文件内容逐字节一致（有测试验证）；
  - 日常提交前自检跑 `--seeds 3` 快速冒烟。
- 输出到 `results/`（加入 `.gitignore` 和 `.dockerignore`）：
  - `raw_runs.csv`、`summary.csv`、`summary.md`（自动生成均值 ± 标准差与留出集结果表）；
  - `results/figures/*.svg`（纯 TS 代码生成矢量柱状/折线图，按“容量线对比图”和“寿命线对比图”分文件输出，直接插 PPT）。

### 8.4 跨机器确定性与可复现保证（Windows `.exe` 与 macOS `.app` 指纹一致）

- 全整数运算，禁止 `Math.random()`、`Date.now()`、`performance.now()` 进入 `src/core`、`src/ui` 和 `src/world`（剥注释后脚本强制扫描，与 9.5 代码范围完全一致）。`FreePool` 领片固定取最小 PFN（位图找首 1 或最小堆），同分决策按固定顺序裁决。
- 运行指纹 `run_fingerprint`（双 32 位 FNV-1a 拼 16 位十六进制）：输入序列严格为 `FreePool 有序 pfn 列表 + 存活块 (blockId, sizeBytes, zoneId, vaddr, pfns 有序列表) 按 blockId 数值升序排序 + slabPagesRecycled + 累计空闲片采样积分 + oomRejectCount + blocksFreedCount + 画像库 contextKey 按字典序排序后的样本汇总`。字段间使用固定分隔符（如 `'|'`）与固定整数进制格式拼接，经 `TextEncoder` 统一编码为 UTF-8 字节流后计算。**FNV-1a 32 位哈希步进必须写 `h = Math.imul(h ^ byte, 0x01000193) >>> 0`**——严禁写 `h * 16777619`（乘积超过 `2^53` 会因 JS 浮点精度丢失导致跨平台或跨版本哈希不一致）。
- **桌面软件“跨机一致性自检”防界面卡死（异步分片让出主线程）**：菜单“帮助 → 跨机一致性自检”在渲染进程本地跑固定 3 个种子（`99, 100, 101`）标准负载各 10000 tick；**每跑 200 tick 执行一次 `await new Promise(r => setTimeout(r, 0))` 让出主线程刷新进度条**，依次算出 3 行指纹后用原生对话框弹窗显示。Node 无头脚本 `--selfcheck` 也打印同样 3 行指纹用于交叉核对。

## 9. 技术栈、工程目录、接口契约与“防偷看未来”硬隔离

### 9.1 技术栈（原生桌面应用）

| 层 | 选型与版本建议 | 说明 |
| --- | --- | --- |
| 语言 | TypeScript `~5.9`（锁 `5.9.3`，`strict: true`） | 强类型契约锁死 01/02/03/04 协作边界；保留 `ts.createSourceFile` 经典 JS AST 接口（严禁升 `typescript@latest` 的 7.x，其主入口已改，会破坏 AST 脚本） |
| 前端构建 | Vite `^8.4`（锁 `^8.4.6`，`base: './'`，根目录 `index.html`） | 输出 `dist/` 供 Electron 加载；根目录 `index.html` 是 Vite 默认入口位置，不要放进 `src/` |
| 桌面应用外壳 | **Electron** `^45.8`（锁 `^45.8.2`） | 原生窗口、图标、菜单、本地文件访问；内置现代 Chromium 与 Node 运行时，目标电脑无需装 Node |
| 安装包打包 | **electron-builder** `^26.18`（锁 `^26.18.1`）+ 本地 `afterPack` ad-hoc 签名钩子 | Windows `portable` + `nsis`；macOS `dmg` + `zip`（打包前对 `.app` 做 ad-hoc 签名） |
| 开发联调 | Node 脚本 `scripts/dev-electron.mjs`（spawn Vite + Electron） | 跨 Win/Mac 无需额外环境变量包 |
| 画布/测试/跑批 | 原生 Canvas 2D + DOM + CSS；Vitest `^5.1`（锁 `^5.1.2`，官方配对兼容 Vite 8）；`tsx` `^4.23`（锁 `^4.23.16`）；Node `worker_threads` | 纯 TS 引擎同源无头并行跑批 |
| Node 与容器 | **Node.js 24 LTS**（`engines.node >=24.0.0`，`@types/node ^24`）；Docker `node:24-alpine`（无头实验与网页构建）与 `nginx:alpine`（辅助预览） | 配 `.dockerignore` 防宿主机依赖污染 |

**2026-12-27 选型版本刷新与已实测结论（锁定进 `package-lock.json`）**：早期选型表停留在 2024 年版本区间（Electron 33 / Vite 5 / Vitest 2 / Node 20 均已于 2026 年进入旧版或 EOL），现统一刷新为 Node 24 LTS 现代维护组合，精确锁定版本为：`electron 45.8.2`、`electron-builder 26.18.1`、`vite 8.4.6`、`vitest 5.1.2`、`typescript 5.9.3`、`tsx 4.23.16`、`@types/node 24.19.5`。以上版本已在 Node `v24.14.1` + npm `11.21.3` 下实测完整 `npm ci`、`ts.createSourceFile` AST 解析、`vitest run` 通过、esbuild 转换可用，且 `electron-builder.yml` 通过 electron-builder 26 官方 `scheme.json` 校验。**Electron 45 二进制安装新机制（团队周知）**：Electron 45 的 npm 包**取消了 postinstall 自动下载二进制**，`npm ci` 后 `node_modules/electron/dist` 默认尚无二进制属正常现象；首次运行 `electron:dev`（内部 `require('electron')`）时会由 `electron/index.js` **自动按需下载并写入 `dist`**，也可在 `npm ci` 后先执行一次 `npx install-electron` 预热（配 `ELECTRON_MIRROR` 环境变量或用户级镜像加速；实测按需下载在镜像源下约十余秒完成）。electron-builder 26 的 `pack:win` 仍由其内置机制拉取打包所需 Electron dist。**npm 11 `allowScripts` 提示**：npm 11.21 安装时可能提示 `esbuild`/`electron-winstaller` 的脚本未列入 `allowScripts`——实测 esbuild 通过可选依赖平台二进制（`@esbuild/win32-x64`）正常工作，无需为此全局放开不明脚本权限；如本地确需放行，按提示用 `npm install-scripts approve esbuild` 显式批准并在方案记录。

### 9.2 工程目录树与文件级所有权（按 01/02/03/04 唯一编号对齐现行目录）

> **编号与目录布局说明（现行标准工程根布局）**：成员编号只有 **01 / 02 / 03 / 04**，分别对应 `01_组长_架构与内核`、`02_成员_进程线程与调度`、`03_成员_内存管理与寿命策略`、`04_成员_设备世界与可视化`。为使仓库根成为标准可运行的 Electron+Vite 工程（`npm start` 开发直启、`npm run pack:win` 产出至 `release/`），**桌面壳层与统一工程入口直接放在仓库根**（`electron/`、`scripts/` 中 01 的门禁/自检/合并/打包脚本、`assets/`、`index.html`、`tsconfig.json`、`vite.config.ts`、`electron-builder.yml`、`afterPack.cjs`、`package.json`）；**四个成员目录保留各自模块镜像子目录**（`src/`、`tests/`，以及 03 的 `tools/`、04 的 `tools/`、`scripts/run_experiments.ts`、`experiments/`），跨包相对 import 原地可编译测试，四个成员目录内不再放置 bat/exe 启动目录。下方树给出**合并后的单棵工程树标准路径**（根壳层路径即仓库根当前路径，`src/`/`tools/`/`experiments/`/`tests/` 在合并时由四个成员目录对应子目录并入），由 `node scripts/merge_mirror.mjs --out <dir>` 在临时目录自动合并，不改动源码目录。同一文件只有一个主责编号，旧 A/B/C/D 成员代号已废止，逐模块换算表见根《技术选型与四人分工.md》。根 `package.json` 与 `package-lock.json` 归 01 收口维护。

```text
OS-course-design/  （合并单树标准路径；根壳层文件现即位于仓库根，模块路径位于对应编号镜像子目录下）
├── README.md                                  # 仓库导航（01）
├── SimOS模拟操作系统详细设计方案-v2.5-最优定稿.md # 本文档（01 维护分工与契约章节）
├── .gitignore / .dockerignore                 # 忽略产物与构建上下文（01）
├── index.html                                 # 根工程入口 HTML（四包直连时引用 /04_.../src/ui/main.ts，合并单树为 /src/ui/main.ts；01 壳、04 实现 main.ts）
├── package.json / package-lock.json           # main 与 scripts 合并、锁版本（01 统一收口，全员 npm ci）
├── tsconfig.json / vite.config.ts             # strict TS 与 Vite base:'./' 构建配置（01）
├── electron-builder.yml / afterPack.cjs       # 打包配置与 mac ad-hoc 签名钩子（01）
├── Dockerfile* / docker-compose.yml / .github # 可选实验/预览容器与云端发布 CI（01，加分项不占主线）
├── experiments/
│   └── default_matrix.json                    # 冻结实验矩阵配置（04；负载参数 D5 冻结）
├── scripts/
│   ├── check_boundaries.mjs                   # 剥注释 AST 边界/防偷看扫描（01 写，全员只读）
│   ├── verify.mjs / selfcheck.ts              # 四步门禁与跨机自检入口（01）
│   ├── dev-electron.mjs / dev_electron.py     # 一键开发拉起脚本（01）
│   └── run_experiments.ts                     # 跑批 CLI 薄包装（04）
├── electron/                                  # 【桌面原生层】01 负责
│   ├── main.cjs                               # BrowserWindow、原生菜单、原生另存为对话框、自检菜单（01）
│   └── preload.cjs                            # contextBridge 安全暴露 simosNative（01）
├── src/
│   ├── core/
│   │   ├── types.ts                           # 【契约圣经】共享 TS 类型（01 维护，D1–D4 只增不改，D5 硬冻结）
│   │   ├── prng.ts                            # mulberry32 与种子派生（01 写，全员只读）
│   │   ├── kernel.ts                          # 总装内核：tick 推进、事件单路分发、ExecHost 宿主桥（01）
│   │   ├── process.ts / threads.ts            # PCB、KSE/UCB 创建销毁与栈申请链路（02）
│   │   ├── scheduler.ts / ult_dispatch.ts     # KSE 级 RR/PRIORITY 与 ULT/Fiber M:N 调度（02）
│   │   ├── sync_ipc.ts                        # 进程内锁/信号量表、queueWaiters/waitQueue 与孤儿锁（02）
│   │   ├── syscall.ts                         # 系统调用分派（sys_alloc/free/socket/io/queue/mutex/sem）（04）
│   │   ├── devices.ts                         # 虚拟磁盘/网络/IRQ、pageCache/socketBuf 索引、closeAnchor（04）
│   │   ├── runtime/                           # natural_free.ts / spawn_queue.ts / world_bridge.ts（04）
│   │   ├── memory.ts                          # 内存模块门面入口（03）
│   │   ├── memory/                            # 【03 专属领地：内存底座】
│   │   │   ├── manager.ts / pool.ts / zone.ts # MemoryManager、FreePool/G3 抽象、zones[K] 容器（03）
│   │   │   ├── slab.ts / pagetable.ts         # Slab 槽位与标准 vpn→pfn / pfnToVpn 页表（03）
│   │   │   ├── defrag.ts / invariants.ts      # 合并腾空与 fast/deep 不变量自检（03）
│   │   │   └── metrics.ts                     # 页片池、准入率与内存指标积分（03）
│   │   ├── policy.ts                          # 策略模块门面入口（03）
│   │   └── policy/                            # 【03 专属领地：寿命感知与路由】严禁未来真值
│   │       ├── engine.ts / presets.ts / preset_types.ts # PolicyEngine 与策略开关预设（03）
│   │       ├── lifecycle_monitor.ts / profile_store.ts  # 事件观测与 32 槽滑窗（03）
│   │       └── inferencer.ts / router.ts      # 寿命推断与选区/聚簇路由（03）
│   ├── world/
│   │   ├── batch_entry.ts / batch_types.ts    # 无头单局批处理入口与参数类型（01）
│   │   ├── fingerprint.ts / selfcheck.ts      # 确定性指纹与跨机自检共享实现（01）
│   │   ├── interpreter.ts / planned_hold.ts   # 微指令解释器（只依赖 ExecHost）与持有期纯函数（04）
│   │   ├── templates.ts / scenario_types.ts   # WorkloadKind 脚本模板与 SITE_* 常量、场景类型（04）
│   │   └── scenarios.ts                       # S1~S6 与 H-S1/H-S2 场景生成器（04）
│   └── ui/                                    # 【04 专属领地】桌面渲染层（经 01 preload IPC 通信）
│       ├── main.ts / native_api.ts / snapshot_adapter.ts # 三视图入口、菜单动作、快照适配（04）
│       ├── view1.ts / view2.ts / view3.ts     # 三视图页面逻辑（04）
│       ├── matrixCanvas.ts / charts.ts        # 页片矩阵画布与指标曲线图（04）
│       └── style.css                          # 深色视觉样式（04）
├── tools/
│   ├── run_experiments.ts / batch_worker.ts / experiment_matrix.ts # worker 池、排序 CSV/MD/SVG 与矩阵展开（04；指标口径由 03 核对）
│   ├── oracle_policy.ts                       # G5 先知参考策略，src 禁引（03）
│   └── g5_bridge.ts                           # G5 序号与区间查询桥（03）
└── tests/integration/
    ├── contract.test.ts / determinism.test.ts / boundary.test.mjs      # 契约、确定性、边界 AST 集成测试（01）
    ├── integration.test.ts / experiment_and_wiring.test.ts            # 跨模块接线与场景/策略矩阵集成测试（01）
    ├── a_scheduler.test.ts                    # 02 的调度/阻塞/锁与内核栈测试（历史文件名保留）
    ├── b_memory.test.ts / memory_runtime.test.ts # 03 的内存守恒/MMU/defrag/回收测试（b_ 为历史文件名）
    ├── c_policy.test.ts                       # 03 的滑窗/超龄/防偷看与既有策略解释器测试（c_ 为历史文件名）
    └── interpreter.test.ts                    # 04 的解释器与设备/场景指令专项测试
```

### 9.3 Electron 桌面原生层与打包配置（01 维护，04 通过 preload 接口对接）

`electron/main.cjs` 与 `electron/preload.cjs` 保持如下职责（完整可运行代码）：

`electron/main.cjs`：
```js
const { app, BrowserWindow, ipcMain, dialog, Menu } = require('electron');
const path = require('path');
const fs = require('fs');

function createWindow() {
  const win = new BrowserWindow({
    width: 1520, height: 960, minWidth: 1280, minHeight: 800,
    title: 'SimOS — 可视化操作系统仿真平台',
    backgroundColor: '#0B1020',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  if (!app.isPackaged && process.env.VITE_DEV_SERVER_URL) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    win.loadFile(path.join(__dirname, '../dist/index.html'));
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: '文件',
      submenu: [
        { label: '导出实验汇总 CSV', click: () => win.webContents.send('menu-action', 'export-csv') },
        { label: '导出当前仿真配置', click: () => win.webContents.send('menu-action', 'export-config') },
        { type: 'separator' },
        { role: 'quit', label: '退出' },
      ],
    },
    { label: '视图', submenu: [{ role: 'reload', label: '刷新视图' }, { role: 'togglefullscreen', label: '全屏切换' }, { role: 'resetZoom', label: '恢复缩放' }] },
    {
      label: '仿真',
      submenu: [
        { label: '运行 / 暂停', click: () => win.webContents.send('menu-action', 'toggle-run') },
        { label: '单步 10 tick', click: () => win.webContents.send('menu-action', 'step-10') },
        { label: '复位当前场景', click: () => win.webContents.send('menu-action', 'reset-sim') },
      ],
    },
    {
      label: '帮助',
      submenu: [
        { label: '跨机一致性自检', click: () => win.webContents.send('menu-action', 'self-fingerprint') },
        { label: '关于 SimOS', click: () => dialog.showMessageBox(win, { title: '关于 SimOS', message: 'SimOS 可视化操作系统仿真平台 v1.0.0', detail: '零预留共享页片池 · 寿命标签主观分流 · 全形态进程线程仿真' }) },
      ],
    },
  ]));
}

ipcMain.handle('simos:save-text-file', async (_evt, payload) => {
  const { defaultName, content, filterName, extensions } = payload;
  const result = await dialog.showSaveDialog(BrowserWindow.getFocusedWindow(), {
    title: '导出仿真数据文件',
    defaultPath: defaultName,
    filters: [{ name: filterName || 'CSV 文件', extensions: extensions || ['csv'] }],
  });
  if (result.canceled || !result.filePath) return { ok: false, canceled: true };
  fs.writeFileSync(result.filePath, content, 'utf8');
  return { ok: true, filePath: result.filePath };
});

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
```

> `src/ui/main.ts` 的 `simosNative.onMenuAction` 订阅分发写死映射：`'export-csv'`、`'export-config'`、`'self-fingerprint'`、`'toggle-run'`、`'step-10'`、`'reset-sim'`，与界面按钮调用同一组控制函数，保证原生菜单与页面按钮行为一致。

`electron/preload.cjs`：
```js
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('simosNative', {
  saveTextFile: (payload) => ipcRenderer.invoke('simos:save-text-file', payload),
  onMenuAction: (callback) => {
    const listener = (_event, action) => callback(action);
    ipcRenderer.on('menu-action', listener);
    return () => ipcRenderer.removeListener('menu-action', listener);
  },
});
```

`electron-builder.yml`（用 `identity: null` 关官方证书自动签名，配合 `afterPack` 在打 dmg/zip 之前完成 ad-hoc 签名）：
```yaml
appId: com.oslab.simos
productName: SimOS
afterPack: scripts/afterPack.cjs
files:
  - dist/**/*
  - electron/**/*
  - package.json
directories:
  output: release
asar: true
win:
  target:
    - target: portable
      arch: [x64]
    - target: nsis
      arch: [x64]
portable:
  artifactName: ${productName}-Portable-${version}.${ext}
nsis:
  oneClick: false
  allowToChangeInstallationDirectory: true
  artifactName: ${productName}-Setup-${version}.${ext}
mac:
  identity: null
  target:
    - target: dmg
      arch: [arm64, x64]
    - target: zip
      arch: [arm64, x64]
  category: public.app-category.developer-tools
  artifactName: ${productName}-${version}-${arch}.${ext}
```

`scripts/afterPack.cjs`（在 electron-builder 生成 `.dmg` 和 `.zip` 之前对每个架构的 `.app` 做 ad-hoc 签名，正确覆盖 Intel 的 `mac/` 目录与 ARM 的 `mac-arm64/` 目录，无需手写易漏的目录通配符）：
```js
// scripts/afterPack.cjs —— 仅针对 macOS 目标在打 dmg/zip 前进行本地 ad-hoc 签名
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const productName = context.packager.appInfo.productName;
  const appPath = path.join(context.appOutDir, `${productName}.app`);
  if (!fs.existsSync(appPath)) {
    throw new Error(`afterPack 未找到待签名应用包: ${appPath}`);
  }
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
  console.log(`[afterPack] 已完成 ad-hoc 签名: ${appPath}`);
};
module.exports = exports.default;
```

### 9.4 内存与策略门面接口契约（所有引用类型字段全部补齐，D1 直接可用）

```ts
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

// MemoryManager 构造注入依赖（由 kernel.ts 总装层注入，03 绝不反向 import 01/02/04 内部文件）：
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
```

> **跨模块职责闭环补充（彻底消除 04（设备）/03（内存）页缓存 UAF 与循环依赖）**：
> - `closeAnchor` 不是 `IMemoryManager` 的方法——它属于 **04 的 `devices.ts` 页缓存管理器**（正文 `sys_close` 调用的 `closeAnchor` 即指 04 侧该函数），由 04 先清理 `pageCache` 索引表（必要时先同步写回脏页），再逐个调用 03 的 `memory.kernelFreeInternal(...)` 释放物理块。
> - `MemoryManager` 缺片救急时只能通过构造注入的 `MemoryDeps.reclaimCleanPageCache` 回调请求 04 回收页缓存，并通过 `isAnchorReclaimEnabled()` 查询开关状态；03 绝不持有、遍历或删除 04 的 `pageCache` Map，也不跨目录 import 04 内部文件。04 调用 03 仅通过 `IMemoryManager` 公开方法（`sysAlloc`/`sysFree`/`kernelFreeInternal`/`pushQueue`/`popQueueForReceiver`/`pinBufferForDma`/`completeDmaIo`/`recordMacroOomReject` 等），单向依赖无环。
> - **Monitor 事件上报与单路分发铁律**：03 在 `sysAlloc` **仅当 `req.channel === 'BUSINESS'` 成功时**经 `deps.emitMonitorEvent` 发 `ALLOC`（内部栈/内核缓冲不发业务 `ALLOC`）；`freeBlockInternal` 第⑤步先把 `pid/sizeBytes/allocTick` 取到局部变量（在清块字段之前），再统一经 `deps.emitMonitorEvent({ type: 'FREE', ... })` 发一次 `FREE`（入队出队移交另发 `QUEUE_TRANSFER`）。`MemoryDeps.emitMonitorEvent` 在 `kernel.ts` 中绑定为总装层唯一函数 **`emitKernelEvent(ev: MonitorEvent)`**：内部只做两件事——① 调 **`policyEngine.onKernelEvent(ev)`**（由它内部唯一转发给 `LifecycleMonitor`/`ProfileStore`）；② 把事件 push 进 `uiEventQueue`（供 UI 动画消费，纯展示不回灌策略）。**严禁在总装层写成既调 `lifecycleMonitor.onEvent(ev)` 又调 `policyEngine.onKernelEvent(ev)`**，否则若 `PolicyEngine` 内部已转发，同一 `ALLOC`/`FREE` 会被喂两次导致滑窗样本双计。04 的 syscall 总线与 02 的调度器发出的 `SYSCALL`/`SCHED_STAT`/`EXEC`/`SPAWN`/`FD_CHANGE`/`KERNEL_TASK` 事件也**全部调用同一个 `emitKernelEvent`**，保证每个事件全系统只进入 03 策略入口一次。
> - **队列与 DMA 的 03/02/04 调用边界**：队列 FIFO 元素在 03 的 `queueBuffers` 中（03 调 `pushQueue`/`popQueueForReceiver`/`drainGlobalQueues` 时内部用 `setSoleHolder` 同步 `holderBlocks`），02 的 `sync_ipc.ts` 只持 `waitQueue: string[]`（`execTag` 字符串列表）：04 的 `syscall.ts` 收到 `pushQueue` 返回 `{ ok: true }` 后自行按 3.5.1 唤醒 `waitQueue` 队首 `execTag`；收到 `popQueueForReceiver` 的 `'OK'/'INCOMPATIBLE'/'EMPTY'` 分别写块句柄/写 0 推进/重新阻塞（初始或收尾同一函数，不需要 03 反向回调唤醒）。04 的 `devices.ts` 对用户缓冲钉页只调 `memory.pinBufferForDma`，磁盘到期 IRQ1 只调 `memory.completeDmaIo`，**绝不直接访问或修改 `BlockRecord.dmaPinCount` 或调用 03 私有 `freeBlockInternal`**（内部 `freeBlockInternal`/`popOneForReceiver`/`completeDeferredReclaim`/`setSoleHolder` 都是 `MemoryManager` 私有实现细节，不暴露在 `IMemoryManager` 上）。
> - **`ExecHost` 接线（04 解释器 ↔ 01 宿主桥 / 04 syscall 总线）**：`world/interpreter.ts` 导出 `stepContext(ctx: ExecContext, budgetTicks: number, host: ExecHost)`（或别名参数名 `hostBridge`，类型一律为 `ExecHost`），从 `'../types'` import `ExecHost` 与 `SyscallInstr`（L1214 的“窄接口 `ExecHost`”即此处 9.4 定义）。01 在 `kernel.ts` 总装层绑定并注入 `ExecHost` 桥闭包（底层分发由 04 `syscall.ts` 实现）：`syscall(ctx, call)` 按 `call.op` 分发到 syscall 总线/队列与锁模块，成功写变量并返回 `'ADVANCE'`，挂起返回 `'BLOCKED'`，业务 `MALLOC` 底层失败返回 `'RETRY_OOM'`；`sleep` 由 01 桥调 02 调度逻辑写 `blockUntilTick = 当前 tick + ticks` 并置 `'SLEEP'` 阻塞（`MALLOC` OOM 重试调 `host.sleep(ctx, 20)` 时不写共享 `BLOCKING_SYSCALL` pendingOp）；`reportMacroOomReject` 直接转调 `memory.recordMacroOomReject`。
> - **`decideAllocation` 与序号查询注入链（G5 Oracle 唯一实验入口）**：`Kernel` 构造器签名写死为 `constructor(..., options?: KernelOptions)`（`KernelOptions` 见上方 types 定义；`backgroundDaemons` 默认 `true`）。总装层先实现本模块内闭包函数 `getCurrentAllocCallOrdinals: CurrentAllocOrdinalQuery = (siteId: string) => { if (bridgeCallKey !== null) return bridgeCallKey; const ctx = getCurrentSteppingExecContext(); return ctx ? { logicalTaskOrdinal: ctx.logicalTaskOrdinal, siteCallOrdinalInTask: ctx.siteCallCounts.get(siteId) ?? 0, refTick: ctx.currentAllocRefTick } : null; }`（其中 `bridgeCallKey` 为 `MemoryDeps` 同级的总装桥私有状态，世界桥 `try/finally` 内赋值与清空；`getCurrentSteppingExecContext()` 是总装桥内部读取当前正在执行脚本的 `ExecContext` 的私有辅助函数，无需暴露到接口参数里）。组装 `MemoryDeps` 时传：
>   ```ts
>   const overrideDecide = options?.decideAllocationOverride;
>   const depsPolicyConfig: Pick<MemoryDeps, 'getCurrentAllocCallOrdinals' | 'decideAllocation'> = {
>     getCurrentAllocCallOrdinals: getCurrentAllocCallOrdinals,
>     decideAllocation: overrideDecide
>       ? (req, zones, pressure) => overrideDecide(req, zones, pressure, getCurrentAllocCallOrdinals)
>       : (req, zones, pressure) => policyEngine.decide(req, zones, pressure),
>   };
>   ```
>   桌面 UI 与普通无头组别均不传 `decideAllocationOverride`；只有 `tools/run_experiments.ts` 在 G5 局传入 4 参覆盖函数（函数体内直接用第 4 参 `queryCurrentOrdinals(req.allocSiteId)` 拿序号三元组，再调纯函数 `computePlannedHoldTicks` 与 `oracle_policy.ts`），**完全不接触 `Kernel` 或 `MemoryManager` 内部字段**。`src/core/kernel.ts` 只接收函数类型签名，绝不 import `oracle_policy.ts` 或 `tools/` 代码，AST 导入白名单检查不受影响。

（注：`IPolicyEngine.getEstimateForContext` 需要拿到该上下文在途块超龄统计，由 03 的 `ProfileStore` 内部直接向 `LifecycleMonitor` 的只读在途表接口查询——两者同在 03 的 `policy/` 目录内部，不违反任何目录边界。）

**`types.ts` 软冻结规则（替代不现实的 D1 硬冻结）**：
- **D1–D4 软冻结**：01（组长）统一管理合并。允许**新增可选字段（`foo?: ...`）和新增 interface/type**；**禁止改已有字段名、删除已有字段、改变已有字段类型或改必填性**。确需破坏性修改时由 01 在群里通知、开 15 分钟同步 PR 一次改完所有引用。
- **D5 硬冻结**：`types.ts` 完全冻结，之后非致命 bug 不修字段结构。

### 9.5 防偷看未来与公平扫描脚本 `scripts/check_boundaries.mjs`（剥注释后再匹配，防注释误伤！）

```js
// scripts/check_boundaries.mjs —— 基于 TypeScript AST 语法树检查（不受注释、字符串、"https://" 或正则字面量 /[/*]/ 干扰）
// 导出纯函数 checkBoundaries(rootDir): string[] 供 Vitest 直接单测（绝不直接在函数内 process.exit）；仅在命令行入口失败时退出。
import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function walkTs(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) walkTs(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

const FORBIDDEN_POLICY_IDS = new Set([
  'willFreeAt', 'futureFreeTick', 'expectedLife', 'plannedDuration', 'lifetimeHint', 'workloadHintForScenario',
]);
const ALLOWED_POLICY_IMPORT = (spec) => spec.startsWith('./') || spec === '../types' || spec === '../prng';

export function checkBoundaries(rootDir = process.cwd()) {
  const errors = [];
  const rel = (f) => path.relative(rootDir, f);
  const policyDir = path.resolve(rootDir, 'src/core/policy');
  const policyFiles = new Set(walkTs(policyDir).map((f) => path.resolve(f)));
  const runtimeFiles = [
    ...walkTs(path.join(rootDir, 'src/core')),
    ...walkTs(path.join(rootDir, 'src/ui')),
    ...walkTs(path.join(rootDir, 'src/world')), // 负载模板同样严禁 Math.random / Date.now
  ].map((f) => path.resolve(f));
  const allFiles = new Set([...policyFiles, ...runtimeFiles]);

  for (const file of allFiles) {
    const code = fs.readFileSync(file, 'utf8');
    const isPolicy = policyFiles.has(file);
    if (/@ts-ignore|@ts-expect-error/.test(code)) {
      errors.push(`${rel(file)}: 禁止使用 @ts-ignore / @ts-expect-error 绕过类型契约`);
    }
    const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);

    const visit = (node) => {
      // 1. import / export ... from 静态与导出转发
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        if (isPolicy && !ALLOWED_POLICY_IMPORT(spec)) errors.push(`${rel(file)}: 策略层 import/export 非白名单模块 "${spec}"`);
        if (!isPolicy && spec.includes('oracle_policy')) errors.push(`${rel(file)}: 非实验文件禁止引用 oracle_policy（仅 tools/ 允许）`);
      }
      // 2. 动态 import('...') 与 require('...') 以及时钟/随机调用
      if (ts.isCallExpression(node)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
          const spec = node.arguments[0].text;
          if (isPolicy && !ALLOWED_POLICY_IMPORT(spec)) errors.push(`${rel(file)}: 策略层动态 import 非白名单模块 "${spec}"`);
        }
        if (ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
          const spec = node.arguments[0].text;
          if (isPolicy) errors.push(`${rel(file)}: 策略层禁止 require("${spec}")（只允许白名单 ES import）`);
          else if (spec.includes('oracle_policy')) errors.push(`${rel(file)}: 非实验文件禁止 require oracle_policy`);
        }
        const callee = node.expression.getText(sf);
        if (callee === 'Math.random' || callee === 'Date.now' || callee === 'performance.now') {
          errors.push(`${rel(file)}: 核心/策略/界面/世界模板代码禁用 ${callee}()`);
        }
      }
      // 3. 策略层禁用未来寿命/场景提示标识符（含 obj.workloadHintForScenario 与 obj['workloadHintForScenario']）
      if (isPolicy && ts.isIdentifier(node) && FORBIDDEN_POLICY_IDS.has(node.text)) {
        errors.push(`${rel(file)}: 策略层代码引用禁用字段标识 ${node.text}`);
      }
      if (isPolicy && ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) && FORBIDDEN_POLICY_IDS.has(node.argumentExpression.text)) {
        errors.push(`${rel(file)}: 策略层通过字符串下标访问禁用字段 ${node.argumentExpression.text}`);
      }
      // 4. 全库禁止 any 关键字（as any、: any 均为 SyntaxKind.AnyKeyword 节点）
      if (node.kind === ts.SyntaxKind.AnyKeyword) {
        errors.push(`${rel(file)}: 禁止使用显式 any 类型（请补齐真实类型定义）`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return errors;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const errs = checkBoundaries(process.cwd());
  if (errs.length) {
    console.error(errs.join('\n'));
    process.exit(1);
  }
  console.log('边界与公平性 AST 检查通过（导入白名单/未来字段/随机源时钟/any 逃逸全部通过）');
}
```

`package.json` 关键脚本（01 配）：
```json
{
  "main": "electron/main.cjs",
  "scripts": {
    "dev": "vite",
    "build": "vite build",
    "typecheck": "tsc --noEmit",
    "test": "vitest run",
    "check:boundary": "node scripts/check_boundaries.mjs",
    "exp": "tsx tools/run_experiments.ts",
    "electron:dev": "node scripts/dev-electron.mjs",
    "pack:win": "npm run build && electron-builder --win",
    "pack:mac": "npm run build && electron-builder --mac",
    "verify": "npm run check:boundary && npm run typecheck && npm run test && npm run build"
  }
}
```

> **PowerShell 与 npm scripts 区别说明（写进团队群置顶）**：PowerShell 5 交互式命令行里不能直接敲 `npm run a && npm run b`（请换行或分号）；但 `package.json` 的 `"scripts"` 在 Windows 上由 **cmd.exe** 执行，里面的 `&&` 完全合法，**不要误删**。

`vite.config.ts` 配置 `base: './'`、`outDir: 'dist'`（根目录默认就是项目根，配根目录 `index.html`）。

### 9.6 “未来盲测”单元测试

在 `tests/c_policy.test.ts` 写 `test_future_blindness_equivalence`：两个策略环境前 1000 tick 接收的 Monitor 事件（含相同的 `ALLOC/FREE` 已发生时间戳）和页片视图完全相同，1000 tick 之后脚本计划不同的未来释放时间线；断言在 `tick=1000` 两边 `getProfileStats()` 与 `decide(req, ...)` 输出深度相等。证明策略输出只取决于已发生事件。

## 10. 桌面软件打包与跨平台/Docker 部署、验收标准操作手册（SOP）

### 10.1 最终交付物（`SimOS-v1.0.0-桌面软件交付包.zip`）

1. **Windows 桌面软件**：
   - `SimOS-Portable-1.0.0.exe`（免安装绿色单文件便携版，U 盘拷贝到任何 Win10/11 电脑双击即弹独立软件窗口）；
   - `SimOS-Setup-1.0.0.exe`（NSIS 安装向导，可自选安装目录、自动创建桌面快捷方式）。
2. **macOS 桌面软件（云端异步加分项，不挤占 8 天核心工期；Windows `.exe` 为唯一必达打包底线）**：
   - `SimOS-1.0.0-arm64.dmg`（Apple Silicon）与 `SimOS-1.0.0-x64.dmg`（Intel x64），并附对应 `.zip` 内 `.app`；
   - 内附 `macOS首次打开说明.txt`（写明 `xattr -cr` 与右键“打开”方法，并诚实注明“本地 ad-hoc 签名不等同于 Apple 官方开发者签名与公证”）。
3. **Docker 辅助环境包（加分项：源码 + `.dockerignore` + Dockerfiles + `docker-compose.yml` 文件保留齐全，本地验证排最后）**：
   - `docker compose run --rm experiments`：默认执行镜像 CMD 的 **3 种子快速冒烟**，并把 `results/` 挂载回宿主机；跑正式全量需显式覆盖命令，例如 `docker compose run --rm experiments npx tsx tools/run_experiments.ts --seeds 30`（默认 2310 局，镜像构建已通过 `COPY experiments ./experiments` 包含 `experiments/default_matrix.json`）；
   - `docker compose up -d web`：Nginx 辅助网页预览（访问 `http://localhost:8080`），供临时浏览器查看，**不作为主交付物宣传**。

### 10.2 开发常用命令（Windows PowerShell 5 逐行或分号执行，兼容 macOS zsh）

国内镜像只作为开发机和按需 CI 配置，不提交会改变依赖解析地址的根目录 `.npmrc`。开发机可在用户级 `.npmrc` 设置镜像，GitHub Actions 和 Docker 使用显式环境变量 `NPM_CONFIG_REGISTRY`。仓库只提交 `package-lock.json`，所有环境使用 `npm ci`，避免本地镜像地址写入锁文件后导致 CI 复现差异。
```ini
registry=https://registry.npmmirror.com
electron_mirror=https://npmmirror.com/mirrors/electron/
electron_builder_binaries_mirror=https://npmmirror.com/mirrors/electron-builder-binaries/
```

开发常用命令：
```bash
npm ci
npm run electron:dev
npm run verify
npm run exp -- --seeds 3
```

### 10.3 打包命令与 GitHub Actions 云端双平台构建（签名时序已修正）

- **本地 Windows 打包**：PowerShell 运行 `npm run pack:win` → `release/` 下产出便携 `SimOS-Portable-1.0.0.exe` 和 `SimOS-Setup-1.0.0.exe`。
- **本地 macOS 打包**：在 Mac 上运行 `npm run pack:mac`（建议命令行设置 `CSC_IDENTITY_AUTO_DISCOVERY=false` 防止误找证书）。因为 `electron-builder.yml` 配置了 `afterPack: scripts/afterPack.cjs` 且 `mac.identity: null`，electron-builder 会在**生成 `.dmg` 和 `.zip` 之前**自动调用 `afterPack.cjs` 对 `context.appOutDir` 下真实存在的 `SimOS.app` 执行 `codesign --force --deep --sign -`——**Intel（输出在 `release/mac/`）与 Apple Silicon（`release/mac-arm64/`）两个架构都会自动被签，且签完才封装 dmg/zip**，不再存在“签裸目录漏签压缩包”或通配符漏掉 x64 的问题。无需在打包完后再手动二次签名。
- **云端自动打包 `.github/workflows/release.yml`（推荐，01 在 D3 前配好）**：
  - `strategy.matrix.os: [windows-latest, macos-latest]`，`actions/setup-node@v4` 指定 `node-version: '24'`，`npm ci` 后（CI 如需桌面开发模式才另加 `npx install-electron`，打包由 electron-builder 自取二进制）分别执行 `npm run pack:win` / `npm run pack:mac`； 后分别执行 `npm run pack:win` / `npm run pack:mac`；
  - macOS 构建步骤显式加 `env: { CSC_IDENTITY_AUTO_DISCOVERY: 'false' }`（配合 `mac.identity: null` 与 `afterPack` 保证 runner 无开发者证书也能稳定 ad-hoc 签名通过）；
  - 用 `actions/upload-artifact@v4` 上传 `release/*.exe`、`release/*.dmg`、`release/*.zip`；打 tag `v1.0.0` 时同步发布到 GitHub Releases。
- **Mac 首次打开说明（写进交付 txt）**：终端执行 `xattr -cr /Applications/SimOS.app`（或在访达中右键“打开”并点确认），必要时重新执行一次 `codesign --force --deep --sign - /Applications/SimOS.app`。

### 10.4 `.dockerignore` 与 Docker 辅助文件（杜绝宿主机 node_modules 污染容器构建）

`.dockerignore`（必须有，防止 `COPY . .` 把 Windows 的 `node_modules` 里 `esbuild.exe` 覆盖进 Alpine Linux 容器导致构建失败）：
```dockerignore
node_modules
dist
release
results
.git
.github
*.log
.DS_Store
```

`Dockerfile.experiments`：
```dockerfile
FROM node:24-alpine
WORKDIR /work
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY tools ./tools
COPY experiments ./experiments
COPY scripts ./scripts
RUN node scripts/check_boundaries.mjs
CMD ["npx", "tsx", "tools/run_experiments.ts", "--seeds", "3"]
```

`Dockerfile.web`：
```dockerfile
FROM node:24-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build
FROM nginx:alpine
COPY --from=builder /app/dist /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
```

`docker-compose.yml`：
```yaml
services:
  experiments:
    build:
      context: .
      dockerfile: Dockerfile.experiments
    volumes:
      - ./results:/work/results
  web:
    build:
      context: .
      dockerfile: Dockerfile.web
    ports:
      - "8080:80"
```

### 10.5 换干净电脑验收“一票否决”检查表（D8=1/3 晚初检、D9=1/4 复检打印前打勾）

> **必达项全部以 Windows 便携 `.exe` 为准**；macOS 与 Docker 为加分项，不因加分项未验而阻塞 1/5 预验收交付。

- [ ] 未装 Node、未装开发环境的 **Windows 10/11 干净电脑**直接双击 `SimOS-Portable-1.0.0.exe`（**SmartScreen 提示说明**：若软件是从浏览器/网盘下载，Windows 可能对未签名 exe 弹蓝色“Windows 已保护你的电脑”拦截页，点击“更多信息 → 仍要运行”即可；用 U 盘直拷通常不带网络标记不会触发；5 秒计时从跳过 SmartScreen 确认、程序主进程启动起算），5 秒内弹出**独立桌面窗口**（非浏览器标签页），图标正常、无白屏、开发者工具控制台 0 报错；NSIS 安装包（若已构建）能正常安装创建桌面快捷方式。
- [ ] （加分项，有 Mac 条件或云端包已出才打勾）macOS 打开对应 `.dmg` 或解压 `.zip`，按说明 `xattr -cr` 后能正常启动 ad-hoc 签名的 `SimOS.app`。
- [ ] 主界面“动态份额伸缩条”与 64×64 页片矩阵工作正常：人为让某一个寿命区（选非 `fallbackZoneId` 的区，排除内核缓存/栈页固有驻留影响）负载完全归零后，该区份额在伸缩条上宽度变 **0**，页片矩阵里也没有该区颜色的空闲残留片（验证零私囤 I2）。
- [ ] 切换到 **`G1_FF` 或 `G6_SITE_ONLY`**：顶部份额条切换为“灰蓝全局占用 + 深灰 FreePool”两段，矩阵上没有伪装成寿命区的绿色普通页（验证 `owner=-2` 标记与染色正确）；跑 S2 时 `G1` 页面里肉眼可见混杂多站点块且存在大量**半满滞留页**（页内仅剩少量慢块存活、大片空槽退不回 FreePool；G1 同样遵守空页即解绑归还，不存在全空死页私囤），切到 `G4` 颜色分带清晰、半满滞留页显著减少。
- [ ] 切换到 **`G3` 固定配额**：自检 `verifyInvariants` 走 `I1-G3` 分支不报 I2 错误；份额条显示“各区业务占用 + 各区私有空闲（同色斜纹）+ 栈借用短段”，**业务私有空闲明显时业务申请绝不跨区借用**（基础设施栈临时借用释放后原路归还来源区 `privateFreePfns`、不沉淀 `infrastructureFree`），`ownedCount + privateFreeCount + infrastructureInUseCount + FreePool` 恒等于 4096、**份额条总宽恒为 100%**；连续多轮创建销毁线程后 `privateFreePfns` 恢复原水位（无单向棘轮）。
- [ ] 演示 **`f = 0` 语义核对**：手动触发短寿洪峰把公共池深灰段压到 0 后，份额伸缩条寿命区宽度不再增长，但已有 partial 页空槽仍可能继续分配成功；系统不会瞬间卡死或提前强收用户内存。
- [ ] 对比实验演示正常：切到 `G3`（固定配额）跑 S5 洪峰能观察到偏斜区配额耗尽、准入率下降与最终 OOM，切回 `G4` 改善；跑 S2 能看到 G4 相比 G1/G2 半满滞留更低且准入吞吐成对展示；跑 S4 能看到初期中性页混住后逐渐分流；跑 S6 能看到寿命标签经数千 tick 自然排空后两轮翻转（讲清楚排空滞后原因）。
- [ ] 进入视图二“全形态映射实验室”，点击 I/O 阻塞按钮能看到 KLT 只阻塞单个、ULT M:1 整组连带、LWP 静态 M:N 部分载体连带（以及切换 N 值的对比）的真实差异；T1 栈统计显示总栈 **96/36/48/4 片**口径一致。
- [ ] 软件菜单点击“导出实验汇总 CSV”，弹出系统原生另存为对话框并成功写出 Excel 可打开的 CSV。
- [ ] 点击“帮助 → 跨机一致性自检”，弹出进度条平滑推进**窗口不冻结**（200 tick 让出一次主线程），最终在另一台干净 Windows `.exe` 和本机 Node `--selfcheck` 上显示的 3 行指纹字符串**完全相同**（若 Mac 包已出且验证可用，再加上 Mac `.app` 三方一致）。
- [ ] （加分项）Docker 辅助命令 `docker compose run --rm experiments` 正常输出 CSV，`docker compose up -d web` 预览页正常打开。

## 11. 4 人压缩工期排期（12/27–1/6 真实日历倒排）、每日门禁与模块开发规范

### 11.1 四人角色重心与文件级唯一归属（统一 01–04 编号，彻底消除交叉）

- **01（组长：架构契约、内核总装、Electron 主进程与打包门禁）**：`types.ts`、`prng.ts`、`kernel.ts`、`electron/main.cjs`、`electron/preload.cjs`、`batch_entry.ts`、`batch_types.ts`、`fingerprint.ts`、`selfcheck.ts`、`scripts/` 中除 `run_experiments.ts` 外的门禁/自检/启动脚本、`vite.config.ts`、`tsconfig.json`、`index.html`、`electron-builder.yml`、`afterPack.cjs`、`.dockerignore`、Docker/CI 发布配置与根 `package.json` 收口；掌管跨组 PR 合并、`npm run verify` 门禁与 Windows 便携包发布。**不再直接编写** 02 的调度器/锁表、03 的分配/策略算法、04 的 UI/解释器/跑批器内部实现。
- **02（进程线程与调度负责人）**：`process.ts`、`threads.ts`、`scheduler.ts`、`ult_dispatch.ts`、`sync_ipc.ts`（含锁/信号量 `waitQueue` 与 `queueWaiters`）与 `tests/integration/a_scheduler.test.ts`。栈块的物理页片申请与释放只调 03 公开接口；`syscall.ts` 中对锁/队列等待者列表的操作通过注入的 `env.sync`（02 模块）完成。
- **03（内存底座与寿命策略负责人）**：`memory.ts`、`src/core/memory/` 全部文件（含 `metrics.ts`）、`policy.ts`、`src/core/policy/` 全部文件，以及 `tools/oracle_policy.ts`、`tools/g5_bridge.ts` 与 `b_memory.test.ts`/`c_policy.test.ts`/`memory_runtime.test.ts`。**内存分配与寿命路由同属一人闭环**（不再拆旧 B/旧 C 两人）；`run_experiments.ts` 的指标 schema 与离线 `phaseFlip` 口径由 03 提供给 04，跑批器文件本身由 04 编写维护。
- **04（系统调用与设备世界、解释器/场景、跑批与前端可视化负责人）**：`syscall.ts`、`devices.ts`、`src/core/runtime/` 三个文件，`interpreter.ts`、`templates.ts`、`scenarios.ts`、`planned_hold.ts`、`scenario_types.ts`，`src/ui/` 全部 9 个文件，`tools/run_experiments.ts`、`batch_worker.ts`、`experiment_matrix.ts`、`scripts/run_experiments.ts`、`experiments/default_matrix.json` 与 `interpreter.test.ts`。`ExecHost` 底层 syscall 分发在 `syscall.ts`（04）实现，01 在 `kernel.ts` 中把它绑定成宿主桥注入解释器；页缓存 `pageCache` 索引归 04，块回收调用 03。
- **文档与 PPT 滚动撰写**：**D5–D7 每人各自提交本组负责模块的说明书文字与 PPT 素材初稿**——01 写总体架构/契约/桌面外壳与打包可移植性/边界门禁，02 写全形态与两级调度/锁同步，03 写页片池不变量/MMU/defrag/寿命学习/主观路由与实验机理分析（04 提供跑批方法说明与数据表），04 写设备/场景/解释器/跑批方法与三视图操作说明；**01 从 D7 起统一排版润色说明书并整合 PPT**（旧规则“D 一人汇总”废止）。旧 A/B/C/D 与 01–04 的文件级换算见 §9.2 与根《技术选型与四人分工.md》。

### 11.2 真实日历倒排工期表（D1=12/27 至 D9=1/4；DoD 只锁工程正确性，实验结论列为待检验假设）

> **为什么不是 D1–D10 顺推**：12/27 为第一天，1/5 上午全队有考试、1/5 下午评优预验收要求交齐全部代码和打印版说明书，1/6 上午正式答辩。因此有效写代码与调参窗口只有 **D1(12/27) ~ D8(1/3) 共 8 天**（其中 1/1–1/3 为元旦假期攻坚黄金期；12/31 为周四，通常非元旦法定假日，若白天有课须按校历预留时间、不要按满负荷全天排，以学校校历通知为准）；**D9(1/4) 不写新功能**，只做定稿打印、跨机复验与 7 分钟内彩排。砍单表第 **1、2、3 顺位（MLFQ、复杂粒子动画、后台每 tick 周期 LRU 改缺片按需 LRU、LWP 动态重绑定改静态 M:N）从 D1 起直接按砍后版本开发**，不等后期触发。**保留 G6、S6、A1–A5、H-S1/H-S2 证据链**（它们无头跑批成本极低，却是回答“静态聚簇 vs 寿命学习”的关键）。Windows 便携 `.exe` 为必达交付底线，macOS 走 GitHub Actions 云端异步、Docker 仅作加分环境，绝不占用核心联调时间。

| 天数与日历 | 01（契约/总装/Electron 原生/打包门禁） | 02（进程线程与调度/同步） | 03（内存底座与寿命策略） | 04（syscall/设备/解释器场景/跑批/UI） | 当日硬门禁（只验工程正确性与契约） |
| --- | --- | --- | --- | --- | --- |
| **D1 · 12/27（今天）** | 1~2 小时最小契约原型核对；写 `types.ts` 全量字段、`prng.ts`、AST 版 `check_boundaries.mjs`（导出 `checkBoundaries`）、`tsconfig.json`、根 `package.json` 脚本收口；写 `main.cjs`（含仿真菜单）/`preload.cjs`、`vite.config.ts`、根 `index.html`、最小 smoke 门禁配置、`electron-builder.yml`/`afterPack.cjs`、`.dockerignore` 与**用户级镜像配置说明**（严禁提交根 `.npmrc`） | 建 `process.ts`/`threads.ts`/`scheduler.ts` 骨架，核对创建 KSE/UCB→栈申请调用契约（向 01 提字段需求） | 建 `pool.ts/zone.ts/slab.ts/invariants.ts` 骨架，实现 `FreePool` 领片/还片与 `fast` 自检 O(1) 增量计数；建 `policy/` 骨架与 `presets.ts`（K=3/2/5、G1~G4/G6 真值表、先验表） | 熟悉 `ExecHost` 与 `syscall.ts` 边界；配合 01 在 `ui/main.ts` 建立订阅 `onMenuAction` 六个动作映射的最小壳与占位视图 | `npm run verify` 一次通过（有 smoke 测试、根 `index.html` 找得到）；Electron 窗口弹出；`npm run pack:win` 出空壳便携包双击不白屏；`types.ts` 进入 D1–D4 软冻结 |
| **D2 · 12/28** | 写 `kernel.ts` tick 主循环、`emitKernelEvent` 单路事件分发与 `MemoryDeps` 组装，打通 ExecHost 宿主桥接线；配合 04 联调 syscall | 进程主 KSE、`RR` 调度、`kernelDebtTicks` 与 `remainingQuantumTicks` 同步扣减；`sync_ipc.ts` `${pid}:${name}` 锁表/信号量表与 `queueWaiters` | 6 档尺寸 Slab 槽分配释放、`recycleIfPageEmpty` 统一解绑归还；标准 `vpn→pfn`/`pfnToVpn`、三类映射表与 `mappingScope` 翻译 | `syscall.ts` 系统调用总线（MALLOC/FREE/TOUCH/SLEEP）与 IRQ1 唤醒调用；**编写 `world/interpreter.ts`**（CALL/RETURN/MALLOC/FREE/TOUCH/IO_READ/LOOP/YIELD/EXIT 与 3.5.3 固定 OOM 重试宏）；64×64 页片矩阵画布与播放/暂停/倍速/单步接真实内核快照 | 页片矩阵随真实分配释放变色；`pool` 守恒 `fast` 自检绿；解释器小脚本跑通创建到退出；`sys_free` 不误删同页其它槽 `PTE` 单测过 |
| **D3 · 12/29** | 总装层检查同 JS 进程两个 `Kernel` 实例零全局可变串扰；配好 GitHub Actions Windows 打包工作流并收口打包配置 | **全形态攻坚**：KSE/UCB 分离、16KB 内核栈 + KLT 2 片用户栈申请、ULT/LWP/**静态 M:N**/Fiber 创建、`UltDispatcher` M:1 与静态 M:N；`sync_ipc` 锁/信号量/队列唤醒接口联调 | 块 `vaddr/vpnBase` 与句柄间接寻址、全局共享页表移交解析、`dmaPinCount`/`pinnedSlotCount` 双计数钉页 + `completeDmaIo` 减计数与延迟回收 | 写完 `interpreter.ts` 剩余指令（锁/信号量/全局队列 `PUSH_Q`/`POP_Q`/`SPAWN_*` 宏，经 `syscall.ts` 调 02 `sync_ipc` 与 03 `memory`）并交样例给 01/02 联调；写各负载 `templates.ts`；`devices.ts` DMA pin/IRQ1 请求侧接线；进程/线程树与 CPU 面板、视图二三层连线与“一键 I/O 阻塞”按钮 | **KLT 阻塞不连带（且 KLT 有 2 片用户栈）、ULT M:1 阻塞整组连带、LWP 静态 N 部分连带、Fiber 不占物理栈块**单测全绿；并发 2 块同页 DMA 钉页互不提前解钉测试过；互斥锁 `ownerTag` 非持有者 `UNLOCK` 拒绝、ULT 持锁退出标 `ORPHANED` 单测过 |
| **D4 · 12/30** | 维护 `verify` 四步门禁与跨模块接线；写说明书“总体架构、公共契约与桌面打包”个人初稿 | `PRIORITY` 调度（**不做 MLFQ**）、孤儿锁 `abnormalLockExitCount`、`kflushd`/`kreclaimd` 内核线程创建与调度、进程退出时调度实体移除与私有锁清理（块/页表回收调 03） | G3 固定配额私有片池分支、大对象离散片组、`memory/metrics.ts`；**实现 `defrag.ts`**（`pageLifeClass` 目标匹配、`PTE.refCount`/`vpnBase` 同步与 `kernelDebtTicks` 计费）；写 `LifecycleMonitor` 滑窗统计、`disk`/`net` 分离分类、`activeInFlight` 维护，开始 `ProfileStore`/`inferencer.ts` | **提前写出 S2、S4、S6 三个核心场景生成器初版与对应模板参数**（`scenarios.ts`/`templates.ts` 归 04）；动态份额伸缩条（含 G1/G2/G6 灰蓝模式）+ 合并腾空流光简化动画 | `npm run verify` 全绿；`test_defrag_unmaps_old_vpn_and_recycles_pte` 通过；`defrag` 同步 `kernelDebtTicks` 真扣 |
| **D5 · 12/31（周四：假期前一日，按校历预留课程时间）** | 保证多 `Kernel` 实例隔离与跨机指纹确定性；修跨组接线 bug；准备 Windows 便携包发组员跨机冒烟；收口 `batch_entry.ts`/`fingerprint.ts` | 修调度并发、睡眠/唤醒与退出回收的调度侧边界，配合 03/04 联调队列与锁恢复 | 完成 G4 零预留公共片池全流程（含缺片 LRU 救急链）与 `verifyInvariants('deep')` 全表字节守恒；完成 32 槽滑窗 + `overdueCap` 退避 + 后验 + `selectZone` 聚簇与 **G6 分支**；向 04 提供指标 schema 与离线 `phaseFlip` 口径 | **主写 `tools/run_experiments.ts`（worker_threads 并行池、CSV 落盘与汇总排序）与 `batch_worker.ts`**（指标口径由 03 提供）；右侧决策旁白与寿命推断面板接真实数据、策略下拉项；补齐 S1/S3/S5 与 H-S1/H-S2 场景并跑通 S1~S6 每场景 1 种子冒烟（S2/S4/S6 用 D4 初版） | **工程门禁 + 负载冻结**：G1/G2/G3/G6/G4 跑完 S2/S4/S6 不崩、`fast` 0 违规、结束 `deep` 与字节守恒 0 违规；`test_s2_g1_page_actually_mixes_lifetimes` 证明混住真实发生；今晚提交负载参数与先验表 commit 并公示 **commit hash 冻结**（此后不改 S2 等负载寿命比例与尺寸分布） |
| **D6 · 01/01（元旦假期）** | 桌面“跨机一致性自检”菜单与 `selfcheck.ts` 联调（200 tick 让出主线程）、双实例交替跑指纹一致与契约/确定性集成测试收口；写个人说明书素材 | 修并发饥饿与死锁；补齐核对 `a_scheduler.test.ts`；完成全形态与调度说明书 2~3 页与 2 页 PPT 素材 | 核验 A1（关在线学习后 `effTotal=0` 不翻转）、G6 与 G3 对照策略正确性；核验跑批指标口径与内存守恒；完成内存不变量与寿命学习说明书素材（与 04 互交） | **首轮全量无头跑批（D6 深夜全量预演）**：默认 **2310 局**（先测单局耗时，均值 >5s 才降为 20 种子 **1540 局**并由脚本断言重算局数）；补齐 SVG 图表生成并出首轮图；双实例同场景对比视图、CSV 导出与自检进度条 UI；写场景/跑批/UI 说明书素材 | **首轮 2310 局（或 1540 局）全量矩阵落盘且 CSV 行数精确等于计划数，S4 下存在计划内各组记录**；`kernelSharedPageTable` 与指纹确定性单测过；每人说明书素材交齐 |
| **D7 · 01/02（元旦假期）** | 冻结公共契约与总装代码（只修 bug）；**汇总说明书初稿排版**（补公式图与首轮图表）、**整合 11 页正讲 PPT 与 6 页附录** | 冻结调度与同步逻辑（只修 bug），核对本组单测；定稿个人说明书文字与 PPT 素材 | **D6–D7 策略权重微调窗口内调机制参数**（只调聚簇加成、触发阈值等权重，**绝不改 D5 冻结负载**）；冻结内存与策略底座逻辑，定稿个人说明书文字 | 配合微调后场景冒烟与 UI 数据核对；录制 **90 秒桌面软件实操精简保底视频**（用 01 打好的 `.exe` 操作录制） | 软件内自检跑 3 万 tick 界面进度条流畅不卡死；1x/5x 倍速与双实例交替跑指纹一致；说明书初稿成型、PPT 初版成型 |
| **D8 · 01/03（假期最后一天：代码硬冻结 + 定稿）** | **中午 12 点后牵头全项目代码/策略/负载硬冻结**（只修崩溃级 bug 且重跑受影响组）；打正式 Windows 便携 `.exe` 与安装包并上传 GitHub Release（macOS 云端异步）；说明书定稿导出 PDF；干净电脑复验 10.5 表并主持彩排 | 冻结调度代码，只待命修崩溃级调度 bug；整理全形态答辩 Q&A 证据与演示环境清单 | 核对最终全量矩阵的内存/策略分组与指标口径（跑批执行与文件归档由 04 执行）；把最终真实数据填入说明书实验机理分析、H1~H4 结论与 PPT 双图（含 H-S1/H-S2 与 `phaseFlipLag1/2/MeanTicks`） | 跑**最终确认版全量矩阵**（默认 2310 局，已降规则则 1540 局）并归档 `summary.md` 与正式 SVG 图；向 03 提供最终图表数据、配合说明书定稿与实操彩排 | **代码硬冻结 commit**；最终 CSV 行数精确核对；抽 10 组串行重跑与并行一致；干净 Windows 电脑双击 `.exe` 流畅演示；**说明书 PDF 定稿**；PPT 正讲 11 页按 **≤6 分 40 秒** 完整彩排第 1、2 遍 |
| **D9 · 01/04（周一：不写新功能，打印 + 备考 + 彩排）** | **上午将最终 PDF 送印/自印装订**（多打 2 份备用）；拷贝安装包源码与 90 秒备份视频到 2 个 U 盘与演示电脑；确认自检指纹与打包版本一致；组织彩排 | 只做演示环境配合与备考，默记全形态调度问答，不碰功能代码 | 默记寿命学习、滑窗与双栈同构问答，整理内存/策略单测证据说明（不跑新实验） | 检查三视图实操动线与 90 秒备份视频可播放性、整理跑批 CSV 数据归档包；默记设备/场景与可视化问答 | 打印版说明书纸质到手无缺页、代码压缩包与仓库 tag `v1.0.0` 归档一致；**正讲计时 ≤6 分 40 秒彩排第 3、4 遍通过（任意一遍超 7 分钟立即砍词重练）** |
| **1/5（周二：考试 + 评优预验收）** | 上午按校历考试；下午评优预验收提交**全部代码与打印版报告**并参与验收；晚上只做 30 分钟轻量走场不改代码 | 参加预验收，主答全形态调度与同步问答 | 下午携带内存/策略实验证据参与预验收与机制问答 | 参加预验收，现场演示软件三视图并主答设备/场景/跑批问题；核对提交包实验产物齐套 | 预验收材料 100% 齐套提交，现场问题只记录不临时改崩代码 |
| **1/6（周三：正式答辩）** | 陈述 **P1（15s）+ P6（25s）+ P11（20s）= 60s**；主答总体架构、契约门禁、打包交付与跨机一致性 Q&A | 陈述 **P3（30s）**；主答全形态进程线程、调度与锁同步 Q&A（协助视图二 I/O 阻塞机制追问） | 陈述 **P2（30s）+ P4/P5（75s）+ P9/P10（50s）= 155s**；主答页片池/MMU/双栈同构与寿命学习/路由 Q&A | 陈述 **P7 实操与讲解（130s）+ P8 实验设计（25s）= 155s**；负责 P7 现场操作与视频保底切换、计时提醒；主答设备/场景/跑批与可视化 Q&A | 正式陈述严格控制在 **7 分钟以内**（目标 6 分 40 秒，红线 <8 分钟） |

> **D1 当晚启动现实说明（重要）**：D1（12/27）正式开工时已是晚间，小时级时间预算有限。**今晚执行顺序严格为：先配好本机用户级镜像（或 `ELECTRON_MIRROR` 环境变量）再跑通 `npm ci`（不提交根 `.npmrc`，避免 Electron 二进制下载卡死）→ 用约 1~2 小时最小闭环核对后优先写全 `types.ts`（合并 3.2.4/4.6/9.4 全部字段含 `callFrames`/`pendingOp`/`pageKind`/`SEM_WAIT`，严禁仓促漏字段）并打通 `npm run verify`（smoke）完成软冻结 → 再跑空壳 `npm run pack:win`；若当晚 `types.ts` 收尾较晚，空壳打包双击验收最迟顺延到 12/28 上午第一件事补做（不得为此压缩 D2 解释器联调）。**

### 11.3 模块开发规范与提交门禁

统一代码约束与开发提示词模板（人工编码与开发辅助工具均须遵守）：

```text
你是 SimOS 桌面仿真软件项目的模块工程师（Electron + TypeScript）。
严格遵守：
1. 只允许修改这些文件：<列出本次授权文件路径>。不要改 src/core/types.ts、package.json 或其它未列文件。
   若发现 types.ts 缺少信息，只能向负责人 01（组长）提议新增【可选字段】或新类型（D1–D4 软冻结期），禁止改已有字段名/类型/删字段。
2. 共享类型一律 import 自 src/core/types.ts，注释和界面文案全部中文。严禁写 any / as any / @ts-ignore（AST 脚本直接报错）。策略层 import 只能用 './' 同目录、'../types' 和 '../prng'。owner 数组是 Int16Array 整数编码（0..K-1 区索引、-1 FreePool、-2 全局混放占用），绝不与字符串 ZoneId 直接比较。私有块释放遵循同进程共享堆（ownerPid 匹配即可），已 freed 块内部清理幂等跳过、外部 sys_free 计 invalidFreeCount；寿命滑窗只学 SYS_FREE 和 TIMER_FREE 两类自然释放样本（EXIT_RECLAIM/CACHE_LRU/ANCHOR_CLOSE 只清在途表不进滑窗），栈与内核缓存不进学习窗口。自然到期释放必须走 releaseNaturalByTimer（校验持有者标签）且仅当 localVars.get(varName)===blockId 才清变量。页缓存索引表归 04 所有，释放必须先由 04 删索引再调 kernelFreeInternal，03 缺片只能调注入的 reclaimCleanPageCache 回调。03 向 Monitor 上报事件只能调 MemoryDeps.emitMonitorEvent（MonitorEvent 含 QUEUE_TRANSFER 分支），FIFO 队列与 handleHolders 变更归 03，外部只调 memory.pushQueue / popQueueForReceiver；04 的 devices 钉页与 IRQ1 解钉只调 memory.pinBufferForDma / completeDmaIo；oomRejectCount 只由 memory.recordMacroOomReject 累加（解释器经 host.reportMacroOomReject）；解释器只依赖 types.ts 中的 ExecHost 接口。
3. 内存底座铁律（G4 主方案）：区名下不允许私囤全空页片——任何 Slab 页 liveSlots 归 0 必须调用 recycleIfPageEmpty 先从映射表删除 vpn 的 PTE、反向表项并归还 vpn 位图，再按 poolMode 归还片源（G4/A* 回公共 FreePool 并满足 FreePool.size + Σ ownedPfns.size === 4096；G3 固定配额模式豁免 I2、Slab 回 privateFreePfns，满足 |privateFreePfns|+|ownedPfns|+|infrastructureInUsePfns|===quota_z 且 FreePool.size===0，严禁出现 infrastructureFreePfns；基础设施栈是 Frame-Group 走 recycleFrameGroupBlock，G3 借自 privateFreePfns 就按 infraOriginZone 原池归还、绝不进公共 FreePool，业务空闲片绝不跨区用于业务分配；G1/G2/G6 全局混放模式占用片标 owner=-2 且空即解绑归还 FreePool）。deferredMappingCount 只存于 ProcessPageTableHandle，freeBlockInternal 先查 b.freed 再查 b.pendingExitReclaim 幂等返回，转延迟立即移出 privateBlocks 且只对 mappingScope==='PROCESS' 加计数。句柄与 DMA 铁律：所有未释放块 handleHolders.size === refCount === 1（队列驻留时持有者标签为 'QUEUE:'+queueName，退出但 DMA 未完的延迟回收标签为 'KERNEL:DEFERRED_RECLAIM'，内核页缓存/Socket 缓冲锚点标签固定为 'KERNEL:ANCHOR'——绝不挂在进程/线程标签下），KSE/UCB/进程退出清扫 holderBlocks 只处理 isBusinessUserBlock（即 b.channel === 'BUSINESS'），sys_free 与 PUSH_Q 拒绝内核块/栈块，sys_free 与 PUSH_Q 遇到 dmaPinCount>0 的块累加 busyFreeCount，IRQ1 解钉后才对 pendingExitReclaim 块执行回收。非共享私有页严格同 ownerPid；所有 isShared 块映射进 kernelSharedPageTable，共享块句柄移交 BlockRecord.refCount 恒等于 handleHolders.size。页表项 PTE 只含 {vpn, pfn, refCount, zoneTag}，严禁加 byteOffsetInPage；物理地址只按 PTE[vpn].pfn*4096 + (vaddr % 4096) 算，defrag 改 vaddr 必须同步改 vpnBase 与新旧 PTE.refCount。
4. 如果改 src/core/policy/：禁止 import 非白名单模块（不许 import ../kernel、../process、../memory 或 world），禁止在代码逻辑里出现未来寿命字段或场景提示字段，禁止 Math.random/Date.now/performance.now（用 ../prng）。
5. 完成后自己在终端逐行运行（PowerShell 交互行不要用 &&，请换行执行）：
   npm run typecheck
   npx vitest run tests/<你的测试文件>
   npm run check:boundary
   全部通过后贴出终端输出再结束。（注：check:boundary 使用 TypeScript AST 语法树解析，注释/普通字符串/正则字面量中的禁用词不会误报。）
```

- 分支固定按编号命名 `feat/01-arch-kernel`、`feat/02-scheduler`、`feat/03-memory-policy`、`feat/04-world-ui`（已有远端分支可先沿用名称，但合并审查按本表目录白名单核对）；每天 12:00、21:00 两次 PR 同步，01（组长）跑 `npm run verify` 全绿合 `main`，全员立即 `git pull`。
- 合并前用 `git diff --name-only main...分支名`（单独一行执行）检查越权文件，越权一律退回让 AI 还原。
- 前端 mock 数据只允许在 04 本地分支调试样式，合并进 `main` 必须由真实 `Kernel` 驱动。

## 12. 测试计划、答辩 PPT 结构与导师高频追问应答（Q&A）

### 12.1 自动化单元测试清单（纳入 `npm run verify`）

**02 负责（`tests/integration/a_scheduler.test.ts`，文件名 `a_` 为历史保留名）**：
- `test_klt_non_cascade_block`：4 个 KLT 中 1 个发起阻塞 `IO_READ`，断言只有它 `BLOCKED`，其余 3 个 `pc` 在后续 50 tick 持续前进。
- `test_klt_has_both_user_and_kernel_stacks`：创建 KLT 断言其同时持有 `4` 片 `isKernelStack=true` 内核栈块与 `2` 片非内核用户栈块（`userStackBlockId > 0`），纯 `KTHREAD` 的 `userStackBlockId === 0`；KLT 退出后两者均释放解绑。
- `test_ult_cascade_block_m1`：8 个 ULT 共享 1 宿主 KSE，其中一个阻塞磁盘 I/O 时其余就绪 UCB 的 `pc` 在阻塞期间不变且 `carrierBlockCascadeTicks > 0`；IRQ1 唤醒后全体恢复推进。
- `test_blocking_syscall_resume_once`：`IO_READ`、`LOCK`、`SEM_WAIT`、空队列 `POP_Q` 各阻塞一次，断言副作用只提交一次、唤醒后只执行恢复收尾。重点覆盖：① ULT 场景唤醒事件发生后、宿主 KSE 尚未被调度前，断言 `kse.blockedOnBehalfOfUtid` **仍为原 `utid` 未提前清零**，直到 UCB `execContext` 收尾写完 `lastSyscallResult`/`localVars`、推进 `pc`、清 `pendingOp` 后才归 `null`；② `LOCK`/`SEM_WAIT` 恢复收尾不重抢锁、不重复减信号量；③ `POP_Q` 唤醒时 `pendingResult` 保持 `null`、队列里块尚未弹出，收尾时现场弹出一次并**直接把 `blockId` 写入 `saveAs`（`pendingOp.saveResultAs`）**，持有者标签变为接收者且 `holderBlocks` 同步迁移；④ **防抢空竞争**：`POP_Q` 唤醒后、真正上 CPU 前由测试注入另一个消费者先把队列弹空，断言该执行流恢复时重新挂回 `QUEUE_WAIT`（`state='BLOCKED'`、保留原 `pendingOp`、不推进 `pc`、`localVars[saveAs]` 未被写成假成功值、`blockedOnBehalfOfUtid` 仍指向该 UCB），再次 `PUSH_Q` 后能正常弹到块完成收尾。
- `test_lwp_mn_static_partial_block`：16 个 UCB 静态映射 4 个 LWP（N=4），令其中 1 个 LWP 阻塞：仅绑定该 LWP 的 UCB 停滞，其余 3 个非阻塞 LWP 上的 UCB `pc` 继续推进，且不发生任何 `boundKseId` 迁移（对比 N=2 时 `carrierBlockCascadeTicks` 更大）。
- `test_fiber_cooperative_no_pool`：Fiber 只有 `YIELD` 才切换协程且不增加 `contextSwitchCount`；所有 Fiber 的 `userStackBlockId === 0`（不占物理片）。
- `test_kernel_stack_alloc_reclaim`：每个 KSE 创建有 `isKernelStack=true` 4 片内核栈块；销毁后经统一释放解绑，先记录测试前基线 `baselineStackPages`（若内核自带 `kflushd`/`kreclaimd` 常驻守护则基线含其栈页），创建销毁 1000 次后 `kernelStackPagesUsed === baselineStackPages` 且 `kernelPageTable` 无新增残留映射。
- `test_workload_kinds_behavior_and_split_io`：磁盘重 I/O、网络会话、计算密集、交互、批处理、常驻、实时各跑 3000 tick 后实测特征符合定义（`diskIoBlockedPermille >= 600`，网络会话型 `netBlockedPermille` 高但不被误判为磁盘批短寿）。
- `test_pcb_state_derivation_and_orphan_lock`：验证 `PCB.state` 派生优先级；以锁表 `ownerTag` 判定——线程 1 持锁时线程 2 退出**不误报**孤儿锁；非持有者 `UNLOCK` 被拒并计 `invalidLockOpCount`；KSE 持锁退出与 **UCB（ULT）持锁退出**均把对应锁置 `ORPHANED` 并计 `abnormalLockExitCount`；信号量计数不足阻塞时 `blockReason === 'SEM_WAIT'`；进程 A 退出不影响进程 B 同名 `${otherPid}:lock1` 互斥锁。
- `test_kernel_debt_ticks_really_charge`（与 3.2.3 时间片扣减规则及 6.4“产生时单点记账”规则严格对齐）：单核无其它就绪竞争、时间片 `quantum=20` 环境下，先让夹具进程初始创建债务在 CPU 上跑完归 0，再记录基线 `baseTotal = getMetricsSnapshot().kernelDebtTicksTotal`：① 给当前 KSE 记 `kernelDebtTicks += 15`（紧邻 `kernelDebtTicksTotal += 15`）：前 15 tick `pc` 不动且 `remainingQuantumTicks` 同步递减，**第 16 tick 在同一个时间片内恢复执行用户指令**（不因还债额外切出），期间断言 `kernelDebtTicksTotal` **不因还债扣减而增加**；② 再记 `kernelDebtTicks += 20`：本次剩余时间片耗尽重排后，下一次被调度时先用剩余债务扣减后再执行用户指令；全程结束后 `kernelDebtTicks` 归 0，且 `getMetricsSnapshot().kernelDebtTicksTotal - baseTotal` **精确等于 `15 + 20 = 35`**（既不多记还债也不漏记期末残余）。

**03 负责·内存底座（`tests/integration/b_memory.test.ts`、`memory_runtime.test.ts` —— 零预留页片池与标准 MMU 核心证明）**：
- `test_pool_invariants_zero_reservation`：G4 模式下执行 50,000 次随机 `sysAlloc` / `sysFree` / `compact` / `releaseProcessResources` 混合操作：**每次操作后 `verifyInvariants('fast')` 返回空数组**；**每 1000 次操作调用一次 `verifyInvariants('deep')` 并断言返回空数组**（含 `owner=-2` 分支的 G1/G6 也各跑 5000 次验证通用守恒）。
- `test_byte_conservation_identity`：每次 deep 检查时验证统一恒等式 `livePayloadBytes + sizeRoundingWasteBytes + emptySlotBytes + bigTailWasteBytes + freePoolFrames*4096 + g3PrivateFreeBytes === 16777216` 精确成立（其中 `g3PrivateFreeBytes = Σ_z |privateFreePfns(z)|*4096`，非 G3 模式恒为 0；存活栈块 `sizeBytes` 已完整含在 `livePayloadBytes` 中，不重复加计）。
- `test_empty_zone_owns_zero_pages`：给快区分配若干块再全部释放，断言快区 `ownedPfns.size === 0`、无残留 `PTE` 指向已回池 `pfn`，`FreePool.size` 恢复 4096。
- `test_standard_mmu_no_byteoffset_in_pte`：断言 `PageTableEntry` 对象键不含 `byteOffsetInPage` 和 `blockId`；同页 4 个 1024B 块共享同一 `vpn` 时 `vaddr` 偏移为 0/1024/2048/3072，用严格标准 MMU 公式算出的 `PA` 精确等于 `pfn*4096 + {0,1024,2048,3072}` 且两两不相交；搬移一个槽后句柄不变、按新 `vaddr` 用 MMU 公式精确落到新物理槽。
- `test_defrag_unmaps_old_vpn_and_recycles_pte`（专防页表解绑漏写）：构造 3 个非共享半满页整理腾空至少 1 个源页，断言源页 `vpn_old` 已从 `pcb.pageTable` 删除且 `oldPfn` 已从 `pfnToVpn` 删除；随后触发 `oldPfn` 被另一进程重新领用，原进程页表无任何项指向 `oldPfn`，搬移块 `b.vpnBase === Math.floor(b.vaddr/4096)`、`b.vpnCount===1`，且源页其余仍存活页 `PTE.refCount` 恒等于页 `liveSlots`（不误删邻居映射）。
- `test_dma_pin_refcount_concurrent`（防布尔覆盖 Bug）：同一 Slab 页内块 A 与块 B 先后发起 `pinUserBuf=true` DMA（页 `pinnedSlotCount` 变 2）→ 第 1 次 IRQ1 完成 A 后 `pinnedSlotCount === 1`，此时跑 `compact` **绝不能搬动该页** → 第 2 次 IRQ1 完成 B 后 `pinnedSlotCount === 0` 才允许整理；另测同一块重复 pin 两次只增加计数并在两次 IRQ1 后归零。
- `test_dma_inflight_free_and_exit_safety`（防钉住期释放计数错乱与 UAF）：块 C 处于 `dmaPinCount > 0` 时调用 `sys_free` 返回 `false` 且 `busyFreeCount + 1`、页 `pinnedSlotCount` 不变；若执行该进程 `releaseProcessResources`，断言块 C 物理页未归还 FreePool、块 `pendingExitReclaim === true`、`handleHolders` 为 `{'KERNEL:DEFERRED_RECLAIM'}`（`size===1`）、`getDeferredBlockCount()` 增加 1 且 `getHolderBlockCount(原标签) === 0`；触发 IRQ1 完成后断言 `dmaPinCount` 归 0（非负）、页计数同步减 1、块 C 最终被解绑释放（无幽灵 PTE，归还位置按 `poolMode`），且 **`b.pendingExitReclaim === false`（从对象状态确认已复位）且 `getDeferredBlockCount()` 减回 0**（内部 `deferredBlockIds` 无残留 ID）；同时验证 `pinUserBuf=true, nonBlock=true` 组合被强制阻塞至 IRQ1；另补“仅共享块 DMA 延迟导致私有页表先销毁”用例：进程退出时无私有延迟块则 `handle.isDestroyed === true`，随后共享延迟块 IRQ1 收尾正常完成且不抛错、不访问已销毁私有表。
- `test_zombie_page_table_until_dma_unpin`：进程退出时仍有 DMA 钉住私有块，断言 `mappingHandle.isZombie === true` 且 `pcb.state === 'TERMINATED'`（**不断言也不实现不存在的 `PCB.state === 'ZOMBIE'`**）、`PCB` 上无 `deferredMappingCount` 属性、PTE 和 VPN 位图保持；在进程已退出后**再次调用** `freeBlockInternal` 或重复触发退出清理钩子，断言该块的私有 `deferredMappingCount` 始终为 1（`pendingExitReclaim` 幂等保护生效）；再构造一个本进程持有的**共享 DMA 钉住块**同时退出，断言它转内核延迟标签但**私有 `deferredMappingCount` 不增加**（共享块不计入私有页表计数）；最后一次 IRQ1 解钉后先解绑释放再减计数，断言 `deferredMappingCount` 归 0、页表销毁与 `vpnBitmap` 释放完成、物理片按 `poolMode` 归还且 `blocksFreedCount` 不因该 `EXIT_RECLAIM` 增加。另补一个 KSE 单独退出场景：同一私有钉住块先因 KSE 退出转延迟、宿主进程随后退出，验证也不会重复 +1。
- `test_defrag_safety_and_real_cpu_cost`：非共享页、共享页、`pinnedSlotCount > 0` 页混合时整理只搬第一类；目标页满足同 `ownerPid` 同 `slotSize` 同 `pageLifeClass`；`movedSlots` 准确、`compactCpuTicksSpent === 2*movedSlots`；由 ULT 发起同步救急时**只累加宿主 KSE 的 `kernelDebtTicks`、不修改 UCB 状态**。
- `test_defrag_excludes_kernel_mapping`：内核 Slab 页、共享页和进程私有页混合时，整理候选只包含 `pageKind='USER_PRIVATE'` 的页（断言代码通过 `pageKind` 过滤，类型与运行期均不读取 `SlabPageInfo.mappingScope`），内核页表和共享页表不被改写。
- `test_kernel_shared_page_table_and_queue_transfer`（跨进程共享页表）：进程 A 把共享块经全局命名队列 `PUSH_Q` 移交、进程 B `POP_Q` 接收后，断言 `handleHolders.size === 1`、`b.refCount === 1`、`b.mappingScope === 'KERNEL_SHARED'`、句柄在 B 中按 `kernelSharedPageTable` 解析出的 `PA` 精确等于原物理槽；B 执行 `sys_free` 一次即释放该块，A 的私有 `pageTable` 全程无该共享块映射。另测跨进程 `POP` 非共享块被拒绝；再测块 `PUSH_Q` 后尚未 `POP` 期间断言 `handleHolders` 恰等于 `{'QUEUE:'+queueName}`（`size===1`），随后原生产者进程执行 `releaseProcessResources` 退出，断言该队列驻留块**未被释放、`freed===false`**，消费者随后 `POP_Q` 仍可正常取得并释放；测试收尾调用 `drainGlobalQueues` 后断言所有块释放。
- `test_defrag_excludes_self_and_two_phase_plan`：① 同组只剩 1 个未满私有页时调用 `compact`，断言 `target.pfn !== source.pfn` 过滤生效、`movedSlots === 0` 不触发 `vpn_old !== vpn_new` 断言；② 构造源页 4 活槽但目标页空槽总数仅 2 的场景，断言跳过该源页不做半成品搬移（源页 `liveSlots` 保持 4）；③ 64B 档构造 `liveSlots=16/64`（≤50% 但 >8 槽）页验证可被源页筛选选中；④ 验证目标页不与本轮源页集合重叠。
- `test_g3_invariants_and_byte_conservation`：G3 模式下初始化和 5000 次随机业务分配释放 + 栈借还混合操作后 `verifyInvariants('fast')` 与 `verifyInvariants('deep')` 均返回空数组（走 `I1-G3` 分支不报 I2 错误），每区满足 `privateFree + owned + infrastructureInUse === quota` 且三集合两两互斥、`owner[pfn]` 全程不变、`infraOriginZone` 与 `infrastructureInUsePfns` 成员一一对应，全局 `FreePool.size === 0`，且字节守恒式（含 `g3PrivateFreeBytes` 项、栈字节已在 `livePayloadBytes` 内）精确等于 16777216。
- `test_pagecache_eviction_no_stale_blockid`（防 04/03 跨模块缓存 UAF）：制造若干干净与脏页缓存，调用 04 侧 `closeAnchor` 与 03 缺片触发的 `reclaimCleanPageCache` 后，断言被回收块的 `blockId` 在 04 的 `pageCache` 索引中已不存在，随后对该 inode 页再次 `sys_read` 必然重新分配新 `blockId` 而绝不返回已 `freed` 的旧块；脏页在 `inodeOpenCount` 未归零时不被 LRU 回收。
- `test_g3_fixed_quota_isolation`：G3 固定配额下打满快区**业务**私有片，慢区私有片全空闲也不能借给**快区业务申请**（慢区栈临时借用释放后仍原路回慢区，不改变慢区配额归属）。
- `test_stack_infrastructure_pool_not_in_business_quota`：G3 下连续执行 50 轮“批量创建/销毁 KSE、KLT、ULT（借还大量栈片）”：每轮借出时记录 `infrastructureInUsePfns` 非空且 `owner[pfn]` 不变、`FreePool.size === 0`，每轮销毁并清理后断言 `infrastructureInUsePfns` 回到仅常驻守护栈基线、各区 `privateFreePfns` **恢复到本轮借前数量（无单向棘轮，业务可用 `privateFree + owned` 不随轮次递减）**、`infraOriginZone` 对应项全部复位 -1；G4 下重复同样轮次断言释放后 `FreePool.size` 恢复且无空栈页滞留 `ownedPfns`，期末 `stackPagesInInfrastructurePool` 回到基线。
- `test_kernel_anchor_tag_and_stack_release_guard`：① 某线程通过阻塞 `IO_READ` 触发页缓存分配后（进程 `fdTable` 内 fd 仍保持打开），断言该缓存块 `handleHolders` 唯一标签恰为 `{'KERNEL:ANCHOR'}`、位于 `holderBlocks.get('KERNEL:ANCHOR')` 桶内而不在该线程标签桶内，且满足 `!isKernelOwned && !isKernelStack && 不在 stackBlockIds` 的业务用户块判定为 `false`；② 触发页缓存分配的那个 KSE 单独退出（同进程仍有其它 KSE 存活），断言缓存块**未被释放、`pageCache` 索引完整且再次 `sys_read` 命中同一 READY 块**（不绕过 04 侧索引、无 UAF）；随后关闭 fd 使全局 `inodeOpenCount` 归零触发 04 侧 `closeAnchor`，断言先删 `pageCache` 索引再释放物理块且 `'KERNEL:ANCHOR'` 桶对应项清零；③ 用户态对内核栈块或本进程用户栈块（`userStackBlockId`）执行 `sys_free` 或 `PUSH_Q` 均被拒绝并计 `invalidFreeCount`（栈块不释放、不入队），且内核栈块 `isKernelOwned === true`、`deep` 自检通过；④ `waitQueue` 中混杂 KSE 与 UCB 标签字符串时按 FIFO `execTag` 顺序依次唤醒且各自收尾到正确 `execContext`。
- `test_queue_ipc_interface_and_holder_sync`：直接通过 `IMemoryManager` 公开接口驱动（不直调 03 私有 `setSoleHolder`/`popOneForReceiver`）：① `pushQueue` 传入他人持有的 `blockId` 或栈块返回 `ok:false, reason:'INVALID'` 且 `invalidFreeCount+1`、原 `handleHolders` 不变；传入 `dmaPinCount>0` 块返回 `reason:'BUSY'` 且 `busyFreeCount+1`；② 持有者合法 `pushQueue` 成功后块进入 03 的 FIFO 且 `handleHolders` 变为 `'QUEUE:'+queueName`、`getHolderBlockCount('QUEUE:'+queueName) === 1`、发送者原标签桶 `getHolderBlockCount(senderTag)` 同步减 1；③ `popQueueForReceiver` 按 `'OK'`（`setSoleHolder` 到 `receiverTag`、反向索引同步）→ 跨进程非共享块返回 `'INCOMPATIBLE'`（块被移到 FIFO 队尾，随后再调用能弹出**后面的其它队列元素**而不会在队首死循环）→ 清空后返回 `'EMPTY'` 三态逐一断言；④ `drainGlobalQueues` 后所有 `QUEUE:` 桶计数归 0。
- `test_sysfree_permission_and_full_teardown`：主断言使用 **`new Kernel(..., { backgroundDaemons: false })` 裸内核夹具**（不启动 `kflushd`/`kreclaimd` 常驻守护、无守护内核栈基线占用）：验证他人非共享私有块不可释放、未持有移交句柄者释放共享块被拒（`invalidFreeCount` 增加且状态不变）；所有进程退出并调用 `drainGlobalQueues` 清空全局队列驻留块后，继续推进虚拟时钟直到磁盘 I/O 队列清空、所有已到期 IRQ1 均已处理完毕、`memory.getDeferredBlockCount() === 0` 且所有进程句柄 `deferredMappingCount` 全为 0，再严格断言非 G3 模式 `FreePool.size === 4096`（G3 模式断言 `Σ|privateFreePfns| === 4096` 且 `FreePool.size === 0`），且三张映射表无残留映射、所有用户/队列/延迟标签 `getHolderBlockCount(tag) === 0` 且 `'KERNEL:ANCHOR'` 桶也为 0。另跑一组默认 `backgroundDaemons: true` 夹具只核对**基线恢复**：断言结束 `FreePool.size`、`getHolderBlockCount('KERNEL:ANCHOR')` 与 `kernelStackPagesUsed` 均回到本测试运行前记录的 `baseline` 值（守护栈不被误杀也不泄漏）。

**03 负责·寿命策略（`tests/integration/c_policy.test.ts`，历史文件名保留）**：
- `test_alloc_request_no_life_keys`：反射检查 `KernelAllocRequest` 对象键无寿命相关字段，也不含 `logicalTaskOrdinal`/`siteCallOrdinalInTask`/`refTick`/`plannedHoldTicks` 等隐藏计划或序号键。
- `test_future_blindness_equivalence`：9.6 节未来盲测等价断言。
- `test_logical_task_ordinal_no_collision`：验证 `(arrivalSeq=0, spawnOrdinalWithinTask=1)` 与 `(arrivalSeq=1, spawnOrdinalWithinTask=0)` 的 `logicalTaskOrdinal` 分别为 `1` 与 `1048576`（互不相等且均为非负安全整数），`mixLogicalSeed` 派生的两组 `localRng` 初值序列也不相同；同批 `count` 个子线程 `spawnOrdinalWithinTask` 互不相同；另断言 `BatchArrivalPlan` 所有条目的 `logicalTaskOrdinal` 均为严格递增负整数序列 `-1, -2, …`（绝对值唯一、全部 `< 0`），与任意脚本侧非负 `logicalTaskOrdinal` 严格不相交，且负值代入 `computePlannedHoldTicks` 后仍确定可复现。
- `test_sliding_window_phase_flip`（显式指定画像上下文 `behaviorTag = 'BT_CPU_SUSTAINED'`、使 `priorFast = 120` 与算式一致）：纯闭环样本测试（不在途注入额外超龄块，验证满 32 窗口 `overdueCap=0`）：先灌 32 个慢样本判 `SLOW`，连续注入 32 个快样本，断言满 32 后 `fastCount + slowCount === 32` 不再增长，并在第 24 个快样本处精确算得 `pFastPermille = floor((24000+960)/40) = 624`（`priorFast=120` 下 `(24*1000 + 8*120)/(32+8)`，≥560 阈值）翻转成 `FAST`（若误用默认 `BT_UNKNOWN` 的 `priorFast=333` 算出的值不同，本测试显式锁定 `BT_CPU_SUSTAINED` 防歧义）。
- `test_overdue_transient_decay_and_no_double_count`：窗口样本少时超龄在途推高 `pSlow`；**同时存在大量 `overdueMidRaw` 与 `overdueLongRaw` 时断言 `longOverdueWeight + midOverdueWeight <= overdueCap`（共享额度不超总上限）**；当窗口样本填满到 32 时断言 `overdueCap=0`、超龄权重不再加入 `nSlow`；对 `SYS_FREE` 释放块先从 `activeInFlight` 与 `blockIndex` 删除再入 `ring`，`slowCount` 只净增一次。
- `test_free_uses_blockindex_natural_free_samples`（原名 `...sysfree_only_samples` 已更正）：`ProfileStore` 收到只含 `blockId` 的 `FREE`（事件本身不带 `allocSiteId`）时，Monitor 凭 `blockIndex` O(1) 找到对应 `contextKey` 更新滑窗；同上下文分别注入 `SYS_FREE`、`TIMER_FREE`、`EXIT_RECLAIM`、`CACHE_LRU`、`ANCHOR_CLOSE` 五种释放原因与栈块释放，断言**只有 `SYS_FREE` 和 `TIMER_FREE` 进入滑窗计数**，其它原因只清在途表不改 `windowSamples`，重复 `FREE` 同一 `blockId` 完全幂等；另测 8 个 KSE 同时阻塞 20 tick 的 `SCHED_STAT` 输入计算 `diskIoBlockedPermille <= 1000`。
- `test_timer_free_safe_release_and_var_guard`：构造世界层自然释放定时器场景：① 第 1 轮 `b0` 存入块 A1 并登记未来到期项；第 2 轮在到期前用新块 B1 覆盖 `localVars['b0']`，到期触发后断言 A1 以 `reason='TIMER_FREE'` 成功释放（`blocksFreedCount` 恰好 +1、滑窗新增 1 个样本、`invalidFreeCount` 不变），而 **`localVars.get('b0')` 仍严格等于 B1 的 `blockId`、B1 未被释放**；② 块在到期前 `PUSH_Q` 移交（持有者变 `'QUEUE:'`）或被提前 `sys_free`：定时器到期不调用失败释放、`invalidFreeCount` 不增加、不重复加滑窗样本；③ 若块处于 `dmaPinCount > 0`，`releaseNaturalByTimer` 返回 `false` 且不置 `pendingExitReclaim`、重排到 `tick+20` 后解钉成功释放。
- `test_exec_context_call_return_and_pendingop`：两层嵌套 `CALL` 后逐层 `RETURN` 精确恢复 `currentFunc` 与 `returnPc`；`LOOP` 展开 10 次迭代中同一 `MALLOC` 的 `allocSiteId` 完全相同且不拼迭代号；`MALLOC` 连续失败进入 `pendingOp` 后跨 20 tick `SLEEP` 保留 `sizeBytes/saveAs/isShared`，第 1 次 + 3 次重试全败只写一次 `saveAs=0`、`oomRejectCount` 只 +1（`initialStarveCount` 恰 +4）；`nonBlock` EAGAIN 写入 `lastSyscallResult = -11` 并自动用户态 `YIELD`（不连带同组其它 UCB）；另断言未展开函数内 `siteTag` 严格等于 `'N'+原始下标`、`LOOP` 副本共享同一 `siteTag`，且 `templates.ts` 导出的 5 个 `SITE_*` 常量均非空、互不相同、前缀分别等于各自固定 `currentFunc + '@'` 并在实际运行中观测到完全相等的 `allocSiteId`。
- `test_a1_disables_all_online_evidence`：`enable_online_profile = false` 时无论喂多少历史释放样本或制造多少 `>2000` tick 超龄在途块，`estimate.effectiveSamples === 0`，相同 `behaviorTag` 下推断输出与冷启动完全一致；并验证 S6 三相位实测 `behaviorTag` **恒为 `'BT_UNKNOWN'`**（通道代表 KSE 不跑用户 burst、无 I/O 阻塞，先验 333/334/333 固定），从而 `online_profile=0` 时 S6 全程不翻转。
- `test_disk_vs_net_block_separation` 与 `test_context_key_stable_across_behavior_tag`：按原规格通过（disk/net 分离与 `contextKey` 不拼 `behaviorTag`）。

**01 / 03 按现有测试文件归属负责（原规划 `tests/d_integration.test.ts` 未单独建文件，不作为负责人代号）**：
> 落盘位置对照：`test_holder_blocks_reverse_index_and_overwrite_exit`、`test_g3_pool_abstraction_and_oracle_lifeclass_used` 位于 **03** 的 `b_memory.test.ts`；`test_s2_g1_page_actually_mixes_lifetimes`、`test_g6_independent_policy_not_degenerated_to_bf`、`test_s4_s6_fixed_arrival_rate` 位于 **01** 的 `experiment_and_wiring.test.ts`；`test_boundary_script_ast` 位于 **01** 的 `boundary.test.mjs`；其余场景矩阵、确定性多实例与契约接线类用例由 **01** 的 `contract.test.ts` / `determinism.test.ts` / `integration.test.ts` 维护。
- `test_s2_g1_page_actually_mixes_lifetimes`（防 `ownerPid` 纯度杀死实验核心）：跑 S2 在 G1/G2 下，断言确实出现**同时装有 `SITE_S2_SLOW` 和 `SITE_S2_FAST` 存活块的非共享私有页**，且后续观察到慢块仍活、快块已释放导致该页滞留；在 G6 下断言同站点优先且跨站点满时全局混填（G6 页 `owner[pfn] === -2`）；跑 S4 断言前 1500 tick 内**按历史页面快照（非仅看 1500 时刻终态）确实存在过**同时含 `SITE_S4_FAST` 与 `SITE_S4_SLOW` 存活块的 `UNKNOWN` 中性页（初期真混住成立）。
- `test_g6_independent_policy_not_degenerated_to_bf`：构造两个不同 `allocSiteId` 的未满页（一站点多空、一站点少空）：当请求来自站点 A 且 A 页剩余空槽**多于**另一站点页时，G6 仍优先选站点 A 页（证明 G6 第一键没被 `UNKNOWN` 关掉退化成 G2）；把 A 站页填满后，下一同站点请求跨站点混填进另一站点页。
- `test_holder_blocks_reverse_index_and_overwrite_exit`：① 同一执行流把 `MALLOC` 结果反复写进同一变量 `b0`（第 1 块 A1 句柄被第 2 块 B2 覆盖但仍未释放），断言 `getHolderBlockCount(该标签) === 2`；执行该 KSE 退出，断言 **A1 与 B2 都被 `EXIT_RECLAIM` 回收**（不靠扫 `localVars` 不漏块）；② ULT 的 `localVars` 里写入一个实际归属 `'QUEUE:'` 队列或他人的块 ID 值，执行 UCB 退出，断言按 `holderBlocks.get(UCB标签)` 回收**不会误释放这些非本人持有块**；③ `PUSH_Q`/`POP_Q` 移交与延迟回收转换全程 `holderBlocks` 与 `handleHolders` 在 `deep` 自检中严格互逆。
- `test_g3_pool_abstraction_and_oracle_lifeclass_used`：① G3 下确认 `FreePool.size === 0` 且本区 `privateFreePfns` 充足时，小对象新 Slab 页与大对象/内核缓冲 Frame-Group 均通过 `availablePoolSize`/`takeFrameFromPool` 正常分配成功；每领走一片立即断言该片已不在 `privateFreePfns`、已进入 `ownedPfns(targetZone)` 且不再能被第二笔申请重复领到；② G5 override 强制返回 `{ targetZoneId: 'Z_FAST', lifeClassUsed: 'FAST' }`（普通推断器对当前冷启动上下文输出 `'UNKNOWN'`），断言新建 Slab 页 `pageLifeClass === 'FAST'`、后续 `lifeClassUsed='FAST'` 请求能命中该页（页 `pageLifeClass` 不被普通推断器覆盖成 `'UNKNOWN'`）。
- `test_world_channel_kse_not_scheduled_and_no_debt_pileup`：跑 S4/S6 断言所有 `worldDriven=true` 的代表 KSE 全程 `state === 'BLOCKED'`、`blockReason === 'WORLD_CHANNEL'`、从未进入 CPU 运行态（不拉高 `contextSwitchCount`、不占 CPU 核面板运行指示）；人为制造世界桥申请触发 `compact` 整理（`movedSlots > 0`）后断言代表 KSE 的 `kernelDebtTicks` 增量严格为 0，而 `compactCpuTicksSpent` 与 `kernelDebtTicksTotal` 按 `2*movedSlots` 正确增加；实测 `behaviorTag` 为 `'BT_UNKNOWN'`。
- `test_scenarios_all_groups_matrix`：S1~S6 与 H-S1/H-S2 在 G1/G2/G3/G6/G4 下全部跑完无异常。
- `test_s4_s6_fixed_arrival_rate`：在 G1、G3、G4、A1、G5 各跑 S4 与 S6，断言世界层 `BatchArrivalPlan` 每个批次的**首次发起 tick 严格等于 `emitTick`**（S4 恒有 `(t - 600) % 20 === 0` 且 `600 <= t <= 19980`、共 970 轮每轮快 4 慢 2；S6 恒有 `t % 20 === 0` 且 `t <= 19980`、共 1000 轮每轮 4 块），相邻 `emitTick` 间隔严格为 20 tick，**不因持有期改变、CPU 抢占或 OOM 重试而偏移**；每块自然释放到期 tick 精确等于 `实际 allocTick + plannedHoldTicks`（在持有期内未提前被其它原因释放时，`freeTick - allocTick === plannedHoldTicks`），且同一条目在 G5 桥查到的 `computePlannedHoldTicks` 与自然定时器使用的值完全一致。
- `test_contract_wiring_single_event_and_oracle_param`：① **Monitor 单路无重复投递**：用 spy 包装 `IPolicyEngine.onKernelEvent` 统计收到次数，跑一段含业务 `MALLOC`、队列 `PUSH_Q`/`POP_Q` 和 `FREE` 的负载，断言每次总线发射的事件到达 `policyEngine.onKernelEvent` **恰好 1 次**（不存在 `emitMonitorEvent` 同时直调 Monitor 和 PolicyEngine 导致的双喂），且 `QUEUE_TRANSFER` 事件的 `type` 通过 `MonitorEvent` 类型断言、不使 `windowSamples` 增加；② **G5 第 4 参查询闭包**：在 `tools/run_experiments.ts` 同构调用方式下构造 `KernelOptions.decideAllocationOverride`，只凭第 4 参 `queryCurrentOrdinals(req.allocSiteId)` 在闭包内拿到当前三元组（不需要也不持有 `MemoryDeps` 实例），断言普通脚本读到的 `siteCallOrdinalInTask` 与该站点 `siteCallCounts` 一致；③ **DMA 公开入口**：不通过内部字段而通过 `memory.pinBufferForDma` 与 `memory.completeDmaIo` 完成 pin → 退出延迟 → IRQ1 解钉全链路，断言 `getDeferredBlockCount()` 最终归 0。
- `test_determinism_multi_instance_and_parallel_order`：同种子重复跑、1x/5x 步长跑、双实例交替跑指纹一致；模拟 worker 乱序完成后排序生成 CSV 与顺序生成逐字节一致。
- `test_boundary_script_ast`：直接 `import { checkBoundaries } from '../scripts/check_boundaries.mjs'` 调用返回 `string[]` 的纯函数（**断言不会调用 `process.exit` 杀死测试进程**），在临时目录构造 fixture 分别验证：① 注释与普通字符串里含 `Math.random()`/`workloadHintForScenario` 不报错；② 正则字面量 `/[/*]/` 后接真实 `Math.random()` 必须被抓出（AST 不受正则内容欺骗）；③ 策略文件中 `import '../kernel'`、`export * from '../process'`、动态 `import('../memory/pool')`、`require('../kernel')`、`obj['workloadHintForScenario']` 全部被抓；④ 写 `as any` 或 `: any` 被抓；⑤ `src/world/templates.ts` 里写 `Date.now()` 被抓出。

### 12.2 答辩 PPT 结构（正讲 11 页，严格 <8 分钟红线、目标精确 6 分 40 秒；另附 6 页 Q&A 备查附录）

> **学校硬约束对齐**：按团队核对的《指导说明书》要求“陈述时间须小于 8 分钟，超时扣分”，**坚决不按 15 分钟或 18 页正讲准备**。本 PPT 文件共 **17 页**：**P1–P11 为正式陈述页（合计口播与操作计时精确 400 秒 = 6 分 40 秒，距 8 分钟红线留有 80 秒安全垫）**；**A1–A6 为备查附录页**（页面右上角统一标“备查”，正讲时**绝不播放**，只在 Q&A 老师追问公式推导/数据细节时按键跳转展示）。
> **现场双保险**：P7 实操页桌面常备一个一键可切的 **90 秒预录高清实操视频窗口**（与 P7 演示动线完全同操作同参数）；一旦现场电脑卡顿、弹窗异常或计时员举牌提醒时间紧，04 立即无缝切到视频播放（01 协助计时提醒）并在讲解词上压缩 P10（P10 为 10 秒弹性页，必要时整页一句话跳过，总时长自动降为 6 分 30 秒）。

| 正讲页码 | 计划用时（累计） | 标题 | 页面核心内容与口播要点 | 主讲/操作 |
| --- | --- | --- | --- | --- |
| **P1** | **15s**（0:15） | 封面：SimOS 主观寿命感知操作系统仿真软件 | 标题、副标题（零预留共享页片池 + 对向双栈动态消长 + 寿命在线学习）、4 人分工；一句话点题：“让 OS 不看未来，自己学会给不同寿命的任务挑位置” | **01** |
| **P2** | **30s**（0:45） | 核心思想溯源：对向共享双栈的计数层推广 | 左图：对向共享双栈 `top1+top2+g=M`；右图：零预留共享 `FreePool` 与 `n_z + f` 计数守恒。口播只讲两句：**容量守恒不变式、可达计数集合与扩张守卫严格对应（`n_z ↔ top`、`f ↔ g`）**、**回缩改事件驱动整片腾空并放宽连续区间与 LIFO 纪律以适配 MMU 分页与乱序 free**（严格证明在附录 A1） | **03** |
| **P3** | **30s**（1:15） | 全形态进程/线程与标准页式内存底座 | 左：KTHREAD / KLT / ULT / LWP / Fiber 五形态一句话特征与 T1 总栈开销 **96/36/48/4 片**（点出 KLT 有独立用户栈、ULT 共享宿主内核栈所以最省）；右：标准 `vpn→pfn` 页表 + `PA = PTE[Math.floor(VA/4096)].pfn*4096 + (VA % 4096)`，无自定义页内偏移字段 | **02** |
| **P4** | **40s**（1:55） | 机制①：不告知寿命，OS 如何学会寿命？ | 系统调用与 I/O 阻塞观测 → `contextKey`（`ownerKindTag` 与 `allocSiteId` 拼接）；**32 样本环形滑窗遗忘** + **在途超龄窗口成熟度退避**（满窗退为 0，防老慢块压制新样本）+ 弱先验 `ALPHA=8`；放 **S6 相位切换实测曲线**（业务相位虚线、标签翻转线、在途老慢块排空下降线），一句话解释排空滞后物理必然性 | **03** |
| **P5** | **35s**（2:30） | 机制②：零预留寿命区、主观选区聚簇与合并腾空 | 快/普通/慢三区（K=2/3/5 可配）只归非空页、空即解绑还池；选页只在本寿命区同 `pageLifeClass` 页中聚簇（不跨寿命混填）；公共池缺片时按需 LRU + 非共享未钉住半满页合并腾空，**每搬 1 槽真实扣 2 tick `kernelDebtTicks` 内核预算** | **03** |
| **P6** | **25s**（2:55） | 数据正确性与实验诚实保障 | 三块短卡片：① 槽位搬移走**内核句柄间接寻址**，更新块 `vaddr` 且同步解绑/增减 `PTE.refCount`，共享页用全局共享页表、DMA 计数钉页不搬；② 负载参数 D5 commit hash 冻结 + H-S1/H-S2 留出集；③ `check_boundaries` 硬隔离防偷看未来（跨机指纹一致截图） | **01** |
| **P7** | **130s（2分10秒）**（5:05） | **现场实操演示（桌面软件 `.exe` 独立窗口）** | 动线精确卡 130 秒：**① 0~25s** S1 全景：份额伸缩、4 核与五形态线程动态图；**② 25~55s** 视图二一键 I/O 阻塞：KLT 单阻塞 vs ULT 整组连带现场切换；**③ 55~90s** S2 对比：切 `G1`（灰蓝全局池、同进程快慢混页）与 `G4`（三色寿命区纯度、页片整批腾空），主看 **`meanStrandedBytes`、半满滞留比例与整片归还速率曲线**（准入率面板仅作陪衬并口播一句“两边准入率都接近 100%，G4 不是靠少放块赢的”；准入率/OOM 剧烈分叉留给 P9 的 S5）；**④ 90~130s** S4 现场实时看快调用点百级 tick 内学习翻转 + S6 用 **`⏩预跑快进到 tick`** 预跑至首轮实测翻转点前的配置目标 **`max(5000, t_stable - 150)`**（未出首轮数据前默认 `7900`；`4950` 仅作切相瞬间对照点）后切倍速实时看相位翻转曲线（若预跑后仍未到翻转点，立即切预跑曲线图或 90 秒预录视频对应段保底） | **04（操作并讲解）** |
| **P8** | **25s**（5:30） | 实验设计：双因果链与分层归因配对 | 一张简图两条链：**容量线** `G4 vs G3`（只差固定配额 vs 零预留共享）；**寿命线**单开关看 `G4 vs A1..A5`（严格单开关消融），组合归因看 **A5（关整理）vs G1/G2**（双方都不整理，排除整理混杂验证寿命策略组合）、**G4 vs G6**（寿命分区与学习组合对纯站点聚簇组合的差异）；主矩阵已补 S4 基线，默认砍单后精确 **2310 局**、30 种子 | **04** |
| **P9** | **40s**（6:10） | 核心实验结果：准入吞吐配对下的两条因果链（真实数据） | 左半页容量线：S5 下 G4 vs G3 的准入率 + 释放吞吐 `blocksFreedCount` + 最终 `oomRejectCount`；右半页寿命线：S2 下 A5 vs G1/G2 与 G4 的 `meanStrandedBytes`、`strandedByteTicksPerFreedBlock`（步长无关）与整片归还率（配对展示准入率）；下方附 **H-S1/H-S2 留出集结果小表**（如实报告成立或边界） | **03** |
| **P10** | **10s**（6:20，弹性可跳） | 消融、K 敏感性与区域数折中 | 只放一张浓缩小多图：A1（关在线学习含超龄在 S6 不翻转）、K=2/3/5 折中曲线各指一下；口播固定一句话：“消融和 K 值实验进一步支持上述机制解释，详见备查附录” | **03** |
| **P11** | **20s**（6:40） | 创新总结、诚实边界与交付形态 | 三点创新一句话总结；两条诚实边界（SLUB 也空页即还，我们差异在同尺寸内寿命+上下文聚簇；句柄间接寻址而非裸指针不变）；交付 **Windows 绿色单文件 `.exe`**（换电脑双击即用）与跨机指纹一致。致谢 | **01** |
| **合计** | **400 秒 = 6 分 40 秒** | — | 四人正讲时长精确核对：**01 = P1+P6+P11 = 60s** → **02 = P3 = 30s** → **03 = P2+P4+P5+P9+P10 = 155s** → **04 = P7+P8 = 155s**（合计 400s；上台前按此分工至少完成 4 遍全程真人计时彩排：D8 两遍、D9 两遍，若彩排需微调整页归属，须同步改本表保持总和 400s 不变） | 全员 |

#### Q&A 备查附录页（共 6 页，正讲不讲，被问到才跳过去）

| 附录页 | 标题 | 备查内容 |
| --- | --- | --- |
| A1 | 双栈容量计数域严格对应证明（守恒式 + 可达单纯形集 + 扩张守卫）与事件化回缩放宽说明 | `(top1, top2, g)` 与 `(n_z, f)` 守卫/迁移公式对照表、I1~I3、`f=0` 页内空槽语义、K>2 推广公式 |
| A2 | 标准 MMU、三类映射表与 `defrag` 页表解绑细节 | `mappingScope` 三类表与 `vpn` 号段隔离图、`PTE.refCount` vs `BlockRecord.refCount` 区别、6.4 六步迁移伪代码 |
| A3 | T1–T3 全形态与调度完整实验数据表 | T1 内核栈/用户栈/总栈三口径表（96/36/48/4）、T2 RR vs PRIORITY 表、T3 静态 N=2 vs N=4 权衡表 |
| A4 | K=2/3/5 基础倾向与 selectZone 打分表及 H-S1/H-S2 留出集完整指标表 | 4.3 完整映射表；两个留出集所有策略均值 ± 标准差全表（含负结果与边界分析） |
| A5 | 与 Linux SLUB 对比、S4 学习曲线与 G6 补充归因图 | `kmalloc` SLUB 诚实对比图、S4“初期中性页真混住→后期分区纯页”曲线、G6 与 G4 跨站点共享页分布图 |
| A6 | 打包跨平台、Docker 辅助与可复现工程清单 | Windows 便携/NSIS 包、macOS ad-hoc（`afterPack`）与 `xattr -cr` 说明、Docker 辅助命令、指纹自检 3 行一致截图 |

### 12.3 导师与评委高频追问 Q&A（终审完备版）

**Q1：你们的“双栈扩展”到底是不是栈？怎么证明不是硬蹭双栈的名字？当公共池为 0 时还能分配吗？**
> **答**：我们明确区分了两个层面，不吹“结构 100% 保留”，也不夸大转移系统同构。
> **严格成立的层是容量计数域与扩张语义**：双栈状态投影为 `(top1, top2, g)`（`top1+top2+g=M`），把每个区名下非空物理页片数记为 `n_z = |Owned_z|`、公共池片数为 `f = |FreePool.size|`，两边满足完全相同的**守恒不变式 `Σn_z + f = M` 与非负边界**，从全零出发的**可达计数向量集合也完全相同**（都是非负整数单纯形格点集），而且扩张动作 `grow` 与 `push` 有完全一致的守卫 `f > 0` 与更新公式 `n_z+1, f-1`。当 `K > 2` 时这就是“K 个区共享同一公共余量 `f`”的多方零配额容量模型。
> **同时我们主动做了三处结构放宽，绝不混淆**：① 放弃连续物理区间（`Owned_z` 是离散 PFN 集合，`n_z` 是集合基数而非几何指针）；② 放弃 LIFO 栈顶纪律；③ 回缩触发由控制器主动 `pop`（`top>0` 随时可弹）改为**用户释放恰好清空整页的事件驱动回缩**——`n_z > 0` 只是回缩的必要非充分条件（所有页都满员时控制器不能凭空 shrink 一页）。所以我们**不宣称完整 LTS 动作触发关系同构**，只宣称上述计数域与扩张语义严格对应。
> 关于公共池耗尽：双栈 `g=0` 连 1 格也塞不进；页片池 `f=0` 表示**任何区都不能再领新物理页（`n_z` 不再增长）**，但已有页片里的空槽仍能继续分配对象，直到空槽也无合适位置且内核回收/合并腾空仍腾不出完整页片时才 OOM。这比纯双栈多榨干了页内残余空隙。

**Q2：你们页表项里有页内偏移吗？小块从一个槽搬到另一个槽后，虚拟地址不变符合真实 CPU MMU 吗？**
> **答**：真实硬件 MMU 只看 `PTE[vpn].pfn` 和虚拟地址 `VA` 的低 12 位：`PA = PTE[vpn].pfn * 4096 + (VA & 4095)`，页表项里**绝对没有自定义的 `byteOffsetInPage`**，我们代码里的 `PageTableEntry` 对象是 `{vpn, pfn, refCount, zoneTag}`——其中 `refCount` 和 `zoneTag` 是**内核软件统计字段**，地址翻译公式只读 `vpn → pfn` 和 `VA` 低 12 位偏移，单测会检查绝对没有 `byteOffsetInPage` 等偏移字段。
> 同一个 4KB 页片里的 4 个小块共享同一个虚拟页 `vpn`，但各自的逻辑虚拟地址 `vaddr` 带有不同的槽字节偏移（0、1024、2048、3072），代入上面的标准公式精确落到各自物理槽位，虚拟字节区间互不重叠。
> 至于槽位合并搬移，我们**坦诚采用内核对象句柄间接寻址**（模拟任务的变量存的是块句柄 `blockId`，类似文件描述符或托管堆引用，而不是裸虚拟地址指针）。搬槽后内核更新这个句柄在块表里的逻辑地址 `vaddr` 和物理页映射，任务下次用 `blockId` 访问时自动解析到新位置，所以绝不会踩旧槽。我们不宣称“裸指针不变”，只说“对持有句柄的模拟任务透明，且每次寻址严格符合硬件 MMU 翻译公式”。另外共享 Slab 页和 `pinnedSlotCount > 0`（页内有计数器记录仍在进行 DMA）的页直接跳过不搬；搬移腾空还会同步减少源页 `PTE.refCount` 并在归零解绑 `pageTable/pfnToVpn` 后才归还物理片，杜绝幽灵页表项。另外坦诚说明寻址路径：因为任务变量存的是句柄，每次访问由内核句柄通道按 `mappingScope` 选择对应页表执行标准 MMU 公式；共享块统一查内核全局共享映射表 `kernelSharedPageTable`，相当于内核提供的统一共享窗口映射服务，不宣称硬件 CR3 会自动查多张表。

**Q3：Linux SLUB 本来就会在整页空闲时立刻释放页，你们“空片即还”跟它有什么区别？“双栈零预留”又在哪起作用？**
> **答**：您说得对——Linux SLUB 在 Slab 全空时确实会通过 `__free_slab` 立即把页还给伙伴系统，所以我们不把“空页立刻归还”包装成超越 SLUB 的新发明。SLUB 真正的 partial-slab 滞留问题是：**按尺寸组织的共享 cache（如 `kmalloc-*`）会把不同子系统、不同调用上下文、寿命迥异的对象放进同尺寸的页里混用**，长命对象赖在 partial 页里导致整页退不掉。我们在同一尺寸档内再按**推断寿命 + 调用上下文**做主观隔离聚簇，这是机制上的差异，定位是教学仿真模型，不宣称性能全面超越生产级 SLUB。
> 至于“双栈零预留”的作用，它解决的是**容量配额层的结构性浪费**，跟“半满页怎么配对象”是两条独立的因果链：传统固定配额分区把物理内存预先切死给几个区，某区流量暴增时它的私有配额满了就 OOM，而隔壁区的预留片闲着也不给借——这是假性 OOM。我们的零预留共享 FreePool 让所有区共用剩余容量、空页随时还池，容量随用流转；要减少页内半满滞留，则靠上面的寿命选区与聚簇把同寿命对象搭配在一起。**一个管容量流转，一个管对象搭配。**

**Q4：按 `allocSiteId`（代码位置）聚簇不就能分开长短寿命了吗？你们为什么还要在线寿命推断？怎么证明赢不是靠静态按代码行分堆？**
> **答**：这正是我们设计 `G6_SITE_ONLY` 对照组的原因。`G6_SITE_ONLY` 不分寿命区，只按 `allocSiteId` 聚簇：它能把不同代码行各自放进自己的页，但**同站点没有未满页时，它会在全局未满页里跨寿命混填**；而我们的 G4 是先按推断寿命分到寿命区，即使在区内和别的代码行共享未满页，也**只跟同推断寿命档的块共享**。
> 更关键的是，静态 `allocSiteId` 有两种情况失效：一是**同一行代码在业务相位切换后寿命变了**（比如 S6：同一个 `biz_buf` 申请点前半段对象活 3000 tick、后半段只活 80 tick），静态按代码行聚簇的键完全没变，根本感知不到变化；二是**同寿命的对象散落在几十个不同代码行**，按行隔离会开出很多半满页，而按推断寿命标签聚簇能把这些不同行但同为短寿的对象聚进快区共享周转。所以实验上我们同时展示 `G4 vs G1/G2`（寿命线对比传统）、`G4 vs G6`（寿命分区对纯站点聚簇的增量）和 **S6 相位切换场景上 `G4` 对比关学习的 `A1`**，三条证据一起验证寿命学习的真实价值。

**Q5：早期画像样本多了之后学错了，后面还能改过来吗？先验概率（比如 620‰）是不是照你们自己的剧本拍的？**
> **答**：为了防“越跑越改不动”，我们用的不是无限累加总计数，而是**最近 32 个闭环样本的固定滑窗环形队列**，窗口外老样本自动出队扣减。另外对于迟迟不释放的长命块，我们用**当前仍在途对象的已活时长实时统计超龄证据**，不看未来，释放后立刻从在途表移除再入滑窗绝不双计；并且超龄证据带**窗口成熟度退避**（上限 `16 - floor(windowSamples/2)`，窗口满 32 时退为 0），冷启动没闭环样本时超龄帮判断，闭环样本足够后完全以真实滑窗为准——因此在满窗组成算例里 24 个新快样本即可让 `pFast` 达 `624‰` 翻转。
> 当然在 S6 真实相位切换时间轴上，旧慢块要到几千 tick 后才陆续到期释放进滑窗，所以我们如实定义了**自然排空滞后指标 `phaseFlipLag1/2/MeanTicks`**：旧慢块还没释放完时它们确实是长寿对象，OS 晚一点翻转反而避免了把活着的老慢块误判成短寿，这个滞后在 PPT 曲线和报告里如实展示。
> 关于先验数值，它是**权重很弱的冷启动软先验**（伪样本强度 `ALPHA=8`），作用只是在还没有样本的前几次分配给个保守倾向，有十几个真实样本后先验占比就被稀释到很小了；我们把它如实定性为冷启动软先验，并在 H-S1/H-S2 留出集上验证过不依赖特定剧本比例。

**Q6：3 个区域（快、普通、慢）够吗？为什么不多分几个细粒度寿命区？**
> **答**：一是寿命推断本身是概率区间，分 3 个粗档对预测误差容错高，档太细边界误差会让大量块进错区；二是每个区都有各自没释放完的“半满尾货页”，区越多尾货份数越多。更细的匹配需求由**区内的页片上下文聚簇与 `pageLifeClass` 档位**承接，不再多切寿命大区。而且我们没只靠嘴说，专门做了 `K=2、K=3、K=5` 的敏感性对比实验并在留出场景验证折中效果，报告里用实测数据说话。

**Q7：你们怎么保证 G4 碎片低不是因为 G3 把申请都 OOM 拒掉、放进来的块少所以“少干活显得干净”？**
> **答**：我们专门防了这个准入偏差。报告里所有碎片指标都和**申请准入率、最终 OOM 拒绝次数 `oomRejectCount`、正常释放块数 `blocksFreedCount`**成对展示（`blocksFreedCount` 只计用户 `sys_free` 与世界层 `TIMER_FREE` 成功释放，跨线程移交不重复计、内核退出回收不计，定义完全确定），并同时列出**`meanStrandedBytes`（时间平均滞留字节数）**与**`strandedByteTicksPerFreedBlock`（单位正常释放块的滞留字节时间积分）**——后者乘回采样步长 16 使量纲不随采样间隔漂移（它与均值排序不一定单调一致，所以两个一起报）。此外寿命线我们用 **A5（G4 关整理）对 G1/G2**（双方都关整理）对比，排除了“G4 多开整理”的混杂因素；严格单开关归因则由 `G4 vs A1..A5` 和 `G4 vs G3` 承担。同时在 G3 对照里，G3 和 G4 的寿命推断、聚簇与腾空代码完全一样，**唯一差别就是私有固定片池 vs 零预留共享池**。此外我们设了从不参与调参的留出场景 H-S1/H-S2，负载参数在 D5 固定 commit 哈希冻结，不靠临时改场景比例刷指标。

**Q8：你们说的“进程/线程全形态”具体做了哪些？怎么证明不是贴标签？**
> **答**：实现模型做了五种：内核线程 KTHREAD（含刷盘 `kflushd`、回收整理 `kreclaimd`，无用户栈）、内核级 KLT（1:1，每个有 16KB 内核栈**和独立 8KB 用户栈**）、用户级 ULT（M:1，各 UCB 有 8KB 用户栈但共享唯一宿主 16KB 内核栈）、轻量级 LWP（M:N 静态映射，N 个 LWP 载体配内核栈，UCB 持有各自用户栈，对比 N=2 与 N=4 的栈开销与部分连带阻塞权衡）、协程 Fiber（主动 yield，共享载体栈不占独立物理栈块）。负载谱系覆盖重 I/O（细分磁盘重 I/O 与网络长等会话两类）、CPU 计算密集、交互、批处理、常驻和实时。真实内存开销上：16 个 KLT 总栈占 **64 片内核栈 + 32 片用户栈 = 96 片**，而 M:1 ULT 只占 **4 片内核栈 + 32 片用户栈 = 36 片**（约省 62% 栈片，但换来整组连带阻塞）；我们有一键现场对比按钮和独立单测断言。

**Q9：交付的是软件吗？换台电脑怎么用？跨平台指纹真的一样吗？**
> **答**：交付 Electron 原生桌面软件。现场主力演示与必达交付是 Windows 绿色单文件便携版 `SimOS-Portable-1.0.0.exe`（以及 NSIS 安装包），拷到任何没装 Node 的 Windows 10/11 电脑双击即弹独立窗口；macOS `.app`/`.dmg` 通过 GitHub Actions 云端 `afterPack` ad-hoc 签名打包作为补充交付（附 `xattr -cr` 说明，诚实注明 ad-hoc 不等于苹果公证）。内核禁用了 `Math.random` 和系统实时钟（连负载模板 `src/world` 也扫），全部用整数种子随机和虚拟 tick；菜单“跨机一致性自检”异步跑 3 个固定种子（每 200 tick 让出主线程不卡界面）显示 3 行指纹，两台干净 Windows 电脑点一下即可当场比对。Docker 附 `.dockerignore` 作为辅助跑批环境。

**Q10：你们规定私有 Slab 页只能装同一 `ownerPid` 的块，那 S2、S4 的“异寿命混住”怎么做到？G1/G2/G6 的占用页又是怎么显示的？**
> **答**：这正是我们专门核过的因果前提。真实 SLUB 的同一 `kmalloc` cache 物理页可以跨进程映射，而我们为简化槽位整理（只改一张私有页表、不动其它进程 PTE）约定非共享私有页单 `ownerPid` 归属。因此 **S2 不是用独立短进程，而是固定 2 个不退出宿主进程（pid 101/102），每批 1 慢 3 快整批原子注入同一个宿主进程**，A 线程和 B 线程共享同一 `ownerPid` 但 `allocSiteId` 不同，G1/G2 确实会把它们装进同一页；**S4 注入的是一个新宿主进程内部的两个不同代码调用点**（一快一慢同 `pid`），初期 `UNKNOWN` 关闭站点聚簇优先、共同填中性页实现真混住，学成后新块分流到快/慢区、旧中性页自然释放腾空，有单测专门断言混住页真实存在。而 G1/G2/G6 不划分寿命区，它们的占用物理片在 `owner[]` 里统一标 `-2`、矩阵染灰蓝，顶部份额条也只显示“灰蓝全局占用 + 深灰 FreePool”两段，绝不伪装成绿色普通区来混淆观众。

**Q11：你们怎么保证队列移交、线程退出和 DMA 并发时不会出现悬空句柄或死锁？**
> **答**：三条账本铁律加单测闭环：第一，任何未释放块的句柄在任意时刻恰好有 1 个持有者标签，躺在全局队列里时持有者是 `'QUEUE:'+queueName` 内核队列对象本身——进程退出只清理 `${pid}:` 前缀标签，绝不会误释放队列里还没被取走的块；`POP_Q` 还会校验块未 `freed` 并拦截跨进程非共享块（移到队尾返回 0，不死循环）。第二，DMA 钉住计数 `dmaPinCount > 0` 的块禁止 `sys_free` 和入队；进程若提前退出，块标记 `pendingExitReclaim` 并转内核延迟持有标签，直到 IRQ1 按记录的原物理页 `pinPfn` 防御性解钉归零后才真正释放槽位和物理页。第三，互斥锁按执行流标签 `ownerTag` 记账，非持有者 `UNLOCK` 拒绝，KSE 和 UCB 持锁异常退出都标 `ORPHANED` 并告警，绝不静默放锁掩盖死锁。这三条都有专门单测覆盖。

## 13. 风险清单与砍单保核心优先级

### 13.1 砍单执行策略（针对 12/27–1/4 的 8 天有效开发窗口：前 3 顺位从 D1 直接执行）

| 砍单顺序 | 对象 | 终稿执行状态与精确口径 |
| --- | --- | --- |
| **第 1 顺位：已从 D1 默认执行（不再预留实现分支）** | MLFQ 多级反馈队列、复杂粒子尾迹动画、多套皮肤主题 | **直接不实现 MLFQ**：只实现 `RR`（20 tick 时间片）与 `PRIORITY`（0 最高优先级抢占），界面下拉框只给这两项；T2 固定跑 `RR / PRIORITY` 两组（60 局），全量实验默认总矩阵精确为 **2310 局**（主对比已含 S4 基线；若未来时间充裕额外实现 MLFQ 才扩为 2340 局，脚本按计划表断言 CSV 行数）。动画只保留格子变色、份额条平滑伸缩与简化合并流光 |
| **第 2 顺位：已从 D1 默认执行** | 每 tick 后台周期页缓存 LRU 扫描 | 不做每 tick 后台周期扫描；统一改为 **`close(fd)` 归零 `closeAnchor` 回收 + `FreePool` 缺片/低水位时的按需 LRU 扫描**（开关 `enable_anchor_bind` 只管缺片/低水位 LRU，关掉它就是消融 A3）。G1/G2 也开启该按需 LRU，保证容量线不因缓存回收开关不一致而混杂 |
| **第 3 顺位：已从 D1 默认执行** | M:N LWP 动态重绑定 | **直接做固定静态 M:N 映射**（创建后 `boundKseId` 不变）。静态映射下 LWP 内核栈开销与部分载体阻塞连带依然真实；T3 改为对比静态 `N=2` 与 `N=4`（各 30 局共 60 局），界面和测试不写半成品动态重绑定开关 |
| **仅剩的应急压缩项（若 D6 进度落后才启用）** | 非紧急后台周期整理建议频率与整理排序复杂度 | 只保留最简贪心整理（同区/同页寿命档同 `ownerPid` 同 `slotSize` 下把 `liveSlots` 最小的非共享未钉住源页往占用率最高目标页塞直到腾空一页，约 20–30 行）；紧急 direct reclaim 与合并腾空本身**保留**（不砍底座核心能力） |
| **🚫 绝不能砍的底线** | — | ① **全形态核心模拟**：KTHREAD（无用户栈）、KLT（内核栈+独立用户栈）、ULT（M:1 连带阻塞）、LWP（静态 M:N 映射与部分阻塞）、Fiber（yield 不占独立栈块）与负载谱系真实行为、16KB 内核栈开销与 `kernelDebtTicks` 真扣预算；② **零预留共享页片池与寿命标签区（G4）**：满足 I1~I4（含 `PTE.refCount` 与解绑规则），页一空即解绑还池、空区严格 0 片，标准 `vpn→pfn` 页表与标准 MMU 公式，份额条与矩阵可见；③ **Monitor 观测 + 32 滑窗在线寿命学习（含超龄退避，不自报寿命、不看未来）**；④ **主观寿命选区与对照证据链**：保留 `G3`（容量线）、`G6`（静态站点聚簇对照）、`S6`（相位切换）与 `A1–A5`、留出集 `H-S1/H-S2`——这些在无头并行跑批中只占很少机时，却是证明机制因果性的核心，绝不因赶工删实验；⑤ **工程与学术诚信门禁**：全量矩阵 CSV 行数精确等于计划局数、`verifyInvariants` 0 违规、D5 负载冻结 commit hash、H-S1/H-S2 与负结果如实报告；⑥ **桌面软件交付底线为 Windows 便携 `.exe` 在干净 Windows 电脑双击独立运行**（macOS `.app`/`.dmg` 云端 ad-hoc 包与 Docker 为加分项，不再把“必须在 D9 借真 Mac 实测”作为阻塞主线的一票否决项） |

### 13.2 技术风险与应对预案（对齐 12/27–1/6 节点）

- **风险 1：解释器与内核联调复杂度高（8 天工期最大风险源）**
  - 预案：所有执行流（KSE 与 UCB）**共用同一个 `stepContext(ctx, budgetTicks, hostBridge)` 解释器函数**（04 在 D2–D3 编写 `interpreter.ts`，只依赖 `ExecContext` 和注入的 `hostBridge.syscall()` 窄接口，不 import `process.ts` 或 `kernel.ts` 内部私有状态）；KSE 与 UCB 的差别只在外层谁发 CPU 预算、阻塞时挂起 KSE 还是挂起 UCB（由 02 的 `scheduler.ts`/`ult_dispatch.ts` 管）。**D3 晚门禁若全形态联调未绿，先砍 LWP 复杂度只保留静态 M:N 基础演示，保证 D4 寿命学习主线如期开工，绝不让解释器拖延过 D4。**
- **风险 2：Best-Fit（G2）或纯站点聚簇（G6_SITE_ONLY）在某些指标上与 G4 接近甚至局部反超**
  - 预案（**全部走机制与诊断层面的正当分析，严禁修改 D5 已冻结的负载参数**）：
    1. **先查工程实现是否偏差**：检查 `allocSiteId` 是否被误拼了动态循环下标导致每次申请键都不同（`LOOP` 展开后 `siteTag` 必须固定）；检查 S2 同批 1A+3B 是否确实注入同一 `pid`（若拆到不同 pid，`ownerPid` 纯度会让 G1/G2 假纯页）；检查 G6 是否错误调用了 6.3 把第一键关掉退化成了 G2；检查 G3 是否偷偷混入了公共池（G3 必须纯私有配额）；检查 G4 的 `pageLifeClass` 过滤和不跨寿命区混填有没有写错。对应单测 `test_s2_g1_page_actually_mixes_lifetimes`、`test_g6_independent_policy_not_degenerated_to_bf` 必须先绿；
    2. **再查机制机理**：如果 G6 在某场景接近 G4，分析是否因该场景同 `allocSiteId` 与寿命标签高度一一对应——这恰好说明理想稳态下静态代码行信息能起粗隔离作用，而寿命推断真正不可替代的增量在**跨站点同寿命聚合、冷启动未知寿命学习（S4）与同一行代码相位切换（S6）**；在报告里把“G6 强在哪、G4 在哪类负载拉开差距”如实写清，反而是深刻的机制分析；
    3. **策略参数微调窗口（D6–D7，即 1/1–1/2）**：允许调整路由器机制权重参数（如置信度收缩、聚簇加成 `+25`、合并腾空触发阈值），绝不动场景生成器里已冻结的寿命持有区间和到达比例；**D8（1/3）中午 12 点后全硬冻结**。
- **风险 3：Electron 打包白屏、现场软件卡顿或答辩超时扣分**
  - 预案：D1 当天必须完成空壳 `.exe` 双击打包验收；`vite.config.ts` 设 `base: './'`，`index.html` 放仓库根目录，`package.json` 的 `"main"` 指向 `electron/main.cjs`。Windows `.exe` 在 D5 与 D8 各做一次干净电脑实测。Mac 包只在 GitHub Actions `macos-latest` 云端用 `CSC_IDENTITY_AUTO_DISCOVERY: 'false'` + `afterPack.cjs` 自动打 ad-hoc 签名异步产出（有 Mac 条件就测，无条件则现场统一用 Windows `.exe` 演示，不承诺 Mac 现场必跑）。
  - **防超时与演示事故**：PPT 正讲严格锁定 11 页 **400 秒（6 分 40 秒）** 脚本（含 130 秒实操），附 6 页标“备查”的附录不主动讲；现场备好 **90 秒同操作预录高清视频**，电脑卡顿或计时员提醒时 3 秒内切换；D8 两遍、D9 两遍真人掐表彩排，**任意一遍超过 7 分钟即判不通过当场删词**，绝不留到 1/6 赌现场发挥。
- **风险 4：全量实验跑批或报告撰写挤压元旦假期时间**
  - 预案：无头模式是纯 CPU 内存计算，`run_experiments.ts` 用 `worker_threads` 并行池（默认 `min(8, max(1, os.cpus().length - 1))` 个 worker）且 deep 自检每局只跑一次。**D5（12/31）冒烟实测单局平均耗时**：若单局均值 ≤5s，直接保留 30 种子跑默认 **2310 局**（8 线程下总耗时完全可控，D6 深夜即可出首轮全量数据）；只有当实测单局均值 >5s 时，才把种子数从 30 降为 20（此时计划总局数精确为 **1540 局** = 600+200+400+120+60+160，由代码断言与展开列表精确相等；同步把报告和 PPT 里的“30 种子/2310 局”全部改为“20 种子/1540 局”）。若还需更快，允许多台组员电脑按 `--seeds` 分片并行跑后合并按 `(groupId, scenarioId, seed)` 排序合并 CSV。说明书写作从 D4 起每人滚动写自己章节，D7 汇总排版，D8 晚导出 PDF，D9 上午打印，绝不拖到 1/5。
