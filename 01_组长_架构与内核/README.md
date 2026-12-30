# 01 工作包说明：总体架构、公共契约、内核总装与桌面交付（`01_组长_架构与内核`）

> **负责人**：01（组长）  
> **编写依据**：仓库根 [《SimOS 模拟操作系统详细设计方案-v2.5-最优定稿.md》](../SimOS模拟操作系统详细设计方案-v2.5-最优定稿.md)（v2.5.5 契约冻结版，以下简称“设计方案”，引用格式如 §2.2）与 [《技术选型与四人分工.md》](../技术选型与四人分工.md)。  
> **边界声明**：本文**只讲 01 负责实现和维护的产物**（是什么、怎么用、怎么实现）。进程/线程状态机与调度锁算法（02）、内存底座与寿命策略算法（03）、系统调用/设备/解释器/场景/三视图 UI/多局并行跑批器（04）**不属于 01 成果**；文中提到它们时仅用于说明“01 的总装层如何调用它们、它们如何调用 01 的接口”，不展开也不冒领其内部实现。

---

## 目录

1. [01 的角色定位与产物全景](#1-01-的角色定位与产物全景)
2. [目录布局、镜像直连与四人边界](#2-目录布局镜像直连与四人边界)
3. [产物①：公共类型契约 `src/core/types.ts`](#3-产物①公共类型契约-srccoretypests)
4. [产物②：确定性随机源 `src/core/prng.ts`](#4-产物②确定性随机源-srccoreprngts)
5. [产物③：内核总装 `src/core/kernel.ts`](#5-产物③内核总装-srccorekernelts)
6. [产物④：无头单局与确定性工具 `src/world/`](#6-产物④无头单局与确定性工具-srcworld)
7. [产物⑤：Electron 桌面原生壳 `electron/`](#7-产物⑤electron-桌面原生壳-electron)
8. [产物⑥：门禁、边界扫描与根工程脚本/配置](#8-产物⑥门禁边界扫描与根工程脚本配置)
9. [产物⑦：桌面打包、安装包分发、Docker 与云端 CI](#9-产物⑦桌面打包安装包分发docker-与云端-ci)
10. [产物⑧：01 的测试集与文档](#10-产物⑧01-的测试集与文档)
11. [常用命令速查（PowerShell 直接复制）](#11-常用命令速查powershell-直接复制)
12. [常见问题与排障 FAQ](#12-常见问题与排障-faq)

---

## 1. 01 的角色定位与产物全景

### 1.1 一句话定位

01 是整个 SimOS 工程的**“架构契约制定者 + 内核组合根（Composition Root）+ 桌面原生外壳与工程链路桥接者 + 质量/边界/确定性守门员”**：

- **契约收口**：全项目共享的 TypeScript 接口与类型集中在 01 的 `types.ts`，任何跨组字段变更必须经 01 修改并跑门禁，杜绝各写一套字段名。
- **总装串联**：01 写 `kernel.ts`，把 02、03、04 提供的子系统模块实例化、用依赖注入（DI）和桥闭包连接起来，并按固定顺序推进每一个模拟时钟周期（tick）。
- **双端同源运行**：同一份纯 TypeScript 内核，既能在 Electron 渲染进程内被界面实时驱动（方案 §2.2），也能在 Node.js 无头进程中被 `runBatch` 调用做确定性实验，不依赖 DOM。
- **桌面交付闭环**：Electron 主进程/preload、Vite/TS 配置、边界 AST 门禁、四包临时合并、electron-builder 打包、仓库内 NSIS 安装包一键分发、Docker/CI 辅助环境均由 01 搭建维护。

### 1.2 01 产物清单（按存放位置）

01 的产物分为两部分：**本目录（`01_组长_架构与内核/`）内的模块源码与测试**，以及**仓库根目录归 01 维护的桌面壳层与工程入口**（《技术选型与四人分工.md》“跨目录修改与合并规则”明确根壳层归 01）。

| 类别 | 产物路径 | 是什么（含义） | 谁在用 / 主要用途 |
| --- | --- | --- | --- |
| 公共契约 | `01/src/core/types.ts` | 全系统唯一权威 TS 类型定义（约 488 行），含数据结构、判别联合与三大接口契约 | 01/02/03/04 全员 `import type`；决定模块间怎么传参 |
| 随机源 | `01/src/core/prng.ts` | 纯整数 `mulberry32` 伪随机与三输入种子混合函数 | 内核、场景生成、测试派生可复现随机序列 |
| 内核总装 | `01/src/core/kernel.ts` | `Kernel` 类与 `createKernel` 工厂：组装各子系统、tick 主循环、事件单总线、`ExecHost` 宿主桥、对 UI/测试暴露统一 API | 04 UI 在渲染进程直接实例化；01 `batch_entry.ts` 无头调用；01 集成测试 |
| 无头单局 | `01/src/world/batch_entry.ts`、`batch_types.ts` | 单局仿真入口 `runBatch`、单任务入口 `runExperimentJob`、运行参数/结果/CSV 行类型、41 项指标固定键序、S6 相位翻转离线计算 | 01 自检与测试；04 的跑批器/worker 作为底层单局执行器调用 |
| 指纹与自检 | `01/src/world/fingerprint.ts`、`selfcheck.ts` | 双 32 位 FNV-1a 运行指纹计算；固定 3 种子跨机一致性自检（与桌面菜单共用） | 跨机器复现性验收；CLI `npm run selfcheck` 与桌面“帮助→跨机一致性自检” |
| 01 测试 | `01/tests/integration/` 下 6 个测试文件 | 契约一致性、确定性、AST 边界盲测、打包合并、跨模块接线与场景矩阵集成测试 | 01 维护，纳入根 `npm test` 与 `npm run verify` |
| 01 文档 | `01/docs/`、`01/README.md` | 说明书个人初稿、跨组整改工单（历史存档）、本说明 | 答辩说明书 01 章节素材、跨组问题留痕 |
| 桌面壳 | 根 `electron/main.cjs`、`electron/preload.cjs` | Electron 主进程（窗口/中文菜单/受限 IPC/原生对话框）与 preload 安全桥 `window.simosNative` | Electron 启动入口（`package.json` 的 `main`）；04 UI 通过 `native_api.ts` 间接调用 |
| 工程脚本 | 根 `scripts/` 下 9 个 01 脚本 | 边界检查、四步门禁、自检 CLI、开发启动、镜像合并、桌面打包、图标生成、安装包分片 | 见 §8 逐一说明（`scripts/` 内**没有** 04 的 `run_experiments.ts`） |
| 工程配置 | 根 `package.json`、`package-lock.json`、`tsconfig.json`、`vite.config.ts`、`index.html`、`electron-builder.yml`、`afterPack.cjs`、`.gitignore`、`.dockerignore` | 统一脚本入口、锁版本、严格 TS 编译选项、Vite 跨包构建、electron-builder 目标与 mac 签名钩子 | 全员 `npm ci` 共用；根 `index.html` 是 HTML 壳，页面内容由 04 `src/ui/main.ts` 挂载 |
| 静态资源 | 根 `assets/icon.ico`、`assets/icon.png`、`packaging/macOS首次打开说明.txt` | 七尺寸 Windows 图标、512×512 PNG 图标、mac 首次打开说明 | 由 `generate_icons.mjs` 确定性生成并打进安装包 |
| 安装包分发 | 根 `安装程序/` | 官方 NSIS 安装向导的 40 MiB 分片 + 零依赖 `安装SimOS.bat` + 哈希清单 | 组员 `git clone` / `git pull` 后直接双击安装，无需 Node、无需 Git LFS |
| 容器与 CI | 根 `Dockerfile.experiments`、`Dockerfile.web`、`docker-compose.yml`、`.github/workflows/release.yml` | 无头实验容器、nginx 网页辅助预览容器、双平台云端打包与 tag 自动发布 | 加分辅助环境，不替代 Electron 桌面主交付物 |
| 仓库导航 | 根 `README.md` | 面向全组与外部使用者的仓库总入口说明（组员一键安装指引等） | 01 维护 |

### 1.3 当前实测基线（最新合并代码实测）

- **边界 AST 扫描**：通过，覆盖 01–04 四包共 **50 个 `src` 源文件**（合并单树打包时同样非空扫描通过）。
- **类型检查**：`tsc -p tsconfig.json --noEmit` 零报错（`strict: true` + `noUncheckedIndexedAccess: true`）。
- **单元/集成测试**：全仓四包合计 **17 个测试文件、142 个用例全部通过**；其中 **01 目录自身为 6 个测试文件、45 个用例全部通过**。设计方案 §12.1 点名的 50 个契约测试用例精确同名覆盖率 **50/50**，且 §12.1 归 02 的 10 个测试已全部唯一集中在 02 的 `a_scheduler.test.ts`。
- **前端生产构建**：`vite build` 成功输出到根 `dist/`。
- **跨机一致性自检固定输出**（3 种子各 10000 tick，独立多次运行逐字节一致）：
  ```text
  seed=99 fingerprint=ec2273ec79bb3880
  seed=100 fingerprint=56c8071ae7d86ff6
  seed=101 fingerprint=9643c1083abae8d4
  ```
  > 注：上列指纹是 03 修复 §6.2 `+25` 聚簇加分死分支后的现行基准（种子 99 不变，100/101 相对旧基准更新）。若内存或策略实现合法变更，指纹基准需由 01 重新实测确认后再更新文档。
- **运行环境**：根 `package.json` 要求 `engines.node >= 24.0.0`（方案 §9.1 标准环境为 Node 24 LTS，CI 与 Docker 均使用 Node 24）。本机开发实测 Node `v22.23.4` 下门禁亦全绿，但**跨机正式验收请以 Node 24 或直接运行打包好的 `.exe` 为准**（`.exe` 内置 Electron 45 自带运行时，目标电脑无需安装 Node）。

---

## 2. 目录布局、镜像直连与四人边界

### 2.1 为什么是“根壳层 + 四包模块目录”布局

项目既要满足**四人分目录并行开发、文件级责任不重叠**，又要满足**根目录是一条标准可运行的 Electron + Vite 工程**（`npm start` 直接起桌面、`npm run pack:win` 直接出包到 `release/`）。因此采用以下布局：

- 属于 01 的桌面壳（`electron/`）、根工程脚本（`scripts/`）、构建/打包配置与入口 HTML **直接放在仓库根**（方案 §9.2 明确根壳层归 01）。
- 属于 01–04 各自的模块源码与测试放在各自编号目录下，并保留与合并单树对应的相对镜像路径：
  - 例如 `01_组长_架构与内核/src/core/kernel.ts` 在合并单树时对应 `src/core/kernel.ts`；
  - `03_成员_内存管理与寿命策略/src/core/memory/manager.ts` 对应合并后的 `src/core/memory/manager.ts`。
- **原地跨包相对 import，日常零拷贝**：四个目录已写好规范的跨包相对 import，例如 01 的 `kernel.ts` 直接 import `../../../03_成员_内存管理与寿命策略/src/core/memory` 与 `../../../02_.../scheduler`；04 的 UI 直接 import 01 的 `kernel.ts`。开发时**不需要**把各组文件互相拷贝合并。
- **打包/单树交付才临时合并**：`scripts/merge_mirror.mjs` 在系统临时目录把根壳层与四包子目录合并成方案 §9.2 的标准单树，并自动把跨包路径归一为单树相对 import。全程不改动四个源码目录。

### 2.2 本目录（`01_组长_架构与内核/`）完整结构

```text
01_组长_架构与内核/
├── README.md                                # 本文档（01 产物使用与实现手册）
├── docs/
│   ├── 说明书初稿-01-总体架构契约与桌面打包.md   # 01 撰写的说明书初稿素材（总体架构/契约/门禁/打包）
│   └── 跨组整改工单-2026-12-28.md             # 跨组审查问题工单存档（条目均已闭环）
├── src/
│   ├── core/
│   │   ├── types.ts                         # 【01 产物】公共类型契约（冻结）
│   │   ├── prng.ts                          # 【01 产物】mulberry32 与种子派生
│   │   └── kernel.ts                        # 【01 产物】Kernel 总装类（tick 主循环/装配/桥接）
│   └── world/
│       ├── batch_entry.ts                   # 【01 产物】runBatch / runExperimentJob / METRIC_KEYS / 相位翻转计算
│       ├── batch_types.ts                   # 【01 产物】RunBatchOptions / ExperimentJob / ExperimentRow / BatchResult
│       ├── fingerprint.ts                   # 【01 产物】computeRunFingerprint（双 32 位 FNV-1a）
│       └── selfcheck.ts                     # 【01 产物】computeSelfcheckLines（3 种子固定自检）
└── tests/integration/
    ├── contract.test.ts                     # types.ts 与设计方案契约代码块 AST 一致性
    ├── determinism.test.ts                  # PRNG/步进等价/多实例/指纹确定性测试
    ├── boundary.test.mjs                    # 边界 AST 门禁的盲测（构造违规样本必须被抓）
    ├── packaging.test.mjs                   # 四包镜像合并与单树门禁测试
    ├── integration.test.ts                  # 跨模块调度/阻塞/锁与 IPC 集成测试
    └── experiment_and_wiring.test.ts        # 实验矩阵展开、worker 一致性与 §12.1 D 组接线测试
```

> `src/core/kernel/`、`src/core/types/`、`src/core/runtime/`、`src/ui/`、`src/world/` 下的 `.gitkeep` 只是早期空目录占位文件，不是模块源码。各成员目录内**禁止另建 `package.json`**，也不要把别人的文件复制到本目录。

### 2.3 与 02 / 03 / 04 的边界（只列接口关系，非 01 产物清单）

| 模块 | 唯一主责 | 它向 01 提供什么（01 怎么调用） | 01 向它提供什么（它怎么调用 01） |
| --- | --- | --- | --- |
| 02：进程/线程与调度（`02_.../src/core/` 的 `process.ts`、`threads.ts`、`scheduler.ts`、`ult_dispatch.ts`、`sync_ipc.ts`） | 02 | `ProcessTable`、`ThreadTable`、`Scheduler`、`UltDispatcher`、`SyncIpc` 等类，由 01 在 `kernel.ts` 实例化并在 tick 各阶段调用 | `types.ts` 中的 `PCB`/`KSE`/`UCB`/`MonitorEvent` 等类型；`prng.ts` 种子函数；栈块物理分配只经 03 `IMemoryManager`（01 不代写其分配逻辑） |
| 03：内存与寿命策略（`memory.ts`、`memory/`、`policy.ts`、`policy/`、`tools/oracle_policy.ts`、`tools/g5_bridge.ts`） | 03 | `MemoryManager`（实现 `IMemoryManager`）与 `PolicyEngine`（实现 `IPolicyEngine`），在 01 `kernel.ts` 中被 new 出来 | `types.ts` 的 `MemoryDeps`/`IMemoryManager`/`IPolicyEngine`/`AllocDecision` 契约；`emitKernelEvent` 单总线回调；`prng.ts` 随机源 |
| 04：系统调用/设备/解释器/场景/UI/跑批器（`syscall.ts`、`devices.ts`、`runtime/`、`world/interpreter.ts` 等、`ui/`、`tools/run_experiments.ts`） | 04 | `VirtualDevices`、syscall 执行函数、`NaturalFreeTable`、`PendingSpawnQueue`、`WorldBridgeState`、`Interpreter`、`buildScenarioPlan` 等，由 01 `kernel.ts` 按阶段调用 | `ExecHost` 接口（由 01 在 `kernel.ts` 绑定桥闭包后传给解释器）；`runBatch`/`runExperimentJob` 单局执行入口；桌面壳 `window.simosNative`（04 UI 仅用于另存文件、原生消息框、菜单订阅等） |

> **防混淆铁律**（依据《技术选型与四人分工.md》）：
> - 成员编号只有 **`01`–`04`**，正式废止用 A/B/C/D 指代成员（旧版 A/B/C/D 的模块拆分与现行目录不同，换算表见《技术选型与四人分工.md》）。
> - `D1–D9` 只表示工期天数，`A1–A5` 只表示寿命策略消融组编号，与成员编号无关。
> - 测试文件名 `a_scheduler.test.ts`（在 02 目录）、`b_memory.test.ts` 和 `c_policy.test.ts`（在 03 目录）只是保留的历史文件名，**按所在目录归属**，不在 01 目录也不归 01 维护。

### 2.4 跨目录协作规则（组员与组长都要遵守）

1. **只改自己目录**：各成员只在自己编号目录内新增/修改本组文件；测试文件在哪组目录就由哪组维护。发现其他组代码有问题时，提 issue 或写入跨组审查工单，不直接越目录改别人文件。
2. **`types.ts` 变更走 01 收口**：需要新展示字段或新接口字段时向 01 提申请，由 01 修改并跑门禁。冻结期内只增**可选**字段或新类型，不改名、不改类型、不删字段。
3. **根 `package.json` / `package-lock.json` 由 01 收口**：其他组员不要直接改根依赖和 `scripts`。新增依赖前先在群里与 01 确认，由 01 统一安装并提交 lockfile，全员统一 `npm ci`。
4. **不手工合并源码**：禁止手工把 02/03/04 的文件复制进 01 或根 `src/`。需要验证单树形态时用 `node scripts/merge_mirror.mjs --out <临时目录>` 自动合并。
5. **跨组问题走工单闭环**：01 审查发现的非 01 问题集中记录在 `docs/跨组整改工单-2026-12-28.md`，写明方案依据、实测证据、建议改法与验收标准，由对应负责人修改后 01 复跑门禁验收（该工单条目均已闭环，作历史存档查阅）。

---

## 3. 产物①：公共类型契约 `src/core/types.ts`

### 3.1 含义：为什么要有 `types.ts`

`types.ts` 是整个项目的**“契约圣经”**，是方案 §3.2.4、§9.4 代码契约的唯一源码落点。四人同时开发不同子系统时，最大的风险是接口理解不一致（例如把千分比写成 0~1 小数、把事件字段名写错、把系统调用状态含义理解偏）。01 把所有跨模块传递的结构和接口集中定义为强类型，配合 `strict: true` 让 TypeScript 编译器在写代码阶段就拦截错位，而不是等运行时崩了再查。

### 3.2 契约内容分类详解

#### （1）基础标识与状态联合（用字符串字面量联合代替魔法数字）

| 类型 | 取值 | 含义 |
| --- | --- | --- |
| `TaskState` | `NEW` / `READY` / `RUNNING` / `BLOCKED` / `TERMINATED` | 进程/执行流五态；`PCB.state` 由子流状态派生 |
| `BlockReason` | `DISK_IO` / `NET_POLL` / `MUTEX_WAIT` / `SEM_WAIT` / `JOIN_WAIT` / `SLEEP` / `QUEUE_WAIT` / `WORLD_CHANNEL` / `null` | 阻塞原因；`WORLD_CHANNEL` 表示世界层代表通道，跳过常规唤醒与就绪调度 |
| `ThreadModel` | `KTHREAD` / `KLT` / `ULT` / `LWP` / `FIBER` | 五种线程/执行流实现形态（具体状态机由 02 实现） |
| `WorkloadKind` | `IO_HEAVY` / `NET_SESSION` / `CPU_HEAVY` / `INTERACTIVE` / `BATCH` / `DAEMON` / `REALTIME` | 负载行为类别（只描述行为特征，不含寿命真值） |
| `LifeClass` | `FAST` / `NORMAL` / `SLOW` / `UNKNOWN` | 寿命估计档（`UNKNOWN` 表示证据不足，保守进普通区） |
| `LifeBucket` | `UFAST` / `FAST` / `NORMAL` / `SLOW` / `USLOW` | 五档类别桶全集，兼容 `K=5` 分区配置 |
| `AllocChannel` | `BUSINESS` / `USER_STACK` / `KERNEL_STACK` / `KERNEL_BUFFER` | 分配通道：业务块走策略选区，栈块走基础设施栈规则，内核缓冲走回退区 |
| `FreeReason` | `SYS_FREE` / `TIMER_FREE` / `EXIT_RECLAIM` / `CACHE_LRU` / `ANCHOR_CLOSE` | 释放原因；Monitor 用 `blockId` 与 `allocTick/freeTick` 反查存活期 |

#### （2）核心数据结构接口（字段约定，不含算法实现）

- **调度侧结构**：`PCB`（进程控制块，含 `pid`、角色、`pageTable`、`state` 等）、`KSE`（内核调度实体，含 `model`、`kernelDebtTicks`、`remainingQuantumTicks`、`blockReason`、`cpuId` 等）、`UCB`（用户级控制块，供 ULT/Fiber 二级调度）、`CallFrame`（调用栈帧）。
- **内存与页表结构**：`PageTableEntry`、`BlockRecord`（块号、大小、所属区、虚拟地址、`handleHolders` 持有者标签集合、`dmaPinCount` 等）、`SlabPageInfo`、`ZoneConfig`（寿命区配置，区 ID 用 `ZoneId = string` 泛化，不写死 3 个区）、`FdEntry`、`MutexRecord`。
- **渲染专用快照 `MemoryRenderSnapshot`**（01 与 03/04 约定的紧凑快照格式）：
  - `zoneIndex: Uint8Array`（4096 项）：`255` = 在公共 FreePool，`254` = 全局占用（`owner=-2`），`0..K-1` = 所属 `zones` 下标；
  - `fillPermille: Uint16Array`：**必须用 `Uint16Array`** 存 0~1000 千分比（若误用 `Uint8Array` 会在 256 处溢出回绕导致界面显示错误）；
  - `flagBits: Uint8Array`：位标志（1=内核栈、2=DMA 钉住、4=共享 Slab 页、8=G3 私有空闲、16=G3 基础设施借用栈页）。

#### （3）判别联合（Discriminated Union）——用 `type` 字段让编译器自动收窄类型

- **`MonitorEvent`（9 种事件）**：内核向策略层与 UI 汇报“已经发生的事”的唯一事件格式。
  - `EXEC` / `SPAWN`：执行流首次运行/派生创建；
  - `SYSCALL`：系统调用发生（含是否非阻塞 `nonBlock`）；
  - `SCHED_STAT`：周期调度统计窗口（每 20 tick 汇总 CPU 使用、磁盘/网络阻塞、就绪等待增量，`activeKseCount` 作归一分母）；
  - `ALLOC`：业务用户块分配成功（**栈块和内核页缓存内部领片不发此事件**，避免污染业务寿命画像）；
  - `FREE`：块释放（带 `allocTick`/`freeTick`/`reason`，Monitor 凭 `blockId` 查内部索引，无需重复传站点键）；
  - `FD_CHANGE`：文件描述符数量变化（供 `LifecycleMonitor` 判断网络会话/服务形态）；
  - `KERNEL_TASK`：内核守护任务动作（`FLUSH_PAGE`/`SCAN_RECLAIM`/`IDLE_SLEEP`）；
  - `QUEUE_TRANSFER`：队列句柄换标签事件（**仅供 UI 动画订阅**，Monitor 不据此改寿命滑窗）。
- **`PendingOp`**：阻塞/重试挂起记录，区分 `MALLOC_RETRY`（分配失败定时重试）、`BLOCKING_SYSCALL`（阻塞系统调用恢复）、`SPAWN_STACK_RETRY`（栈片不足派生重试）。其中 `BLOCKING_SYSCALL` 落实 v2.5.5 核心契约：**结果投递与 `POP_Q` 现场消费分离**——`IO_READ`/`SOCK`/`LOCK`/`SEM_WAIT` 唤醒时投递结果写入 `pendingResult`，而 `POP_Q` 唤醒后现场重新消费队列（`pendingResult` 恒为 `null`，`instr.saveAs` 存于 `saveResultAs`），`resumePc` 统一指明恢复后要执行的指令位置。
- **`MicroInstr` 与 `SyscallInstr`**：
  - `MicroInstr` 描述任务微指令脚本（`CALL`/`RETURN`/`MALLOC`/`FREE`/`TOUCH`/`IO_READ`/`SOCK`/`LOCK`/`SEM_WAIT`/`PUSH_Q`/`POP_Q`/`SLEEP`/`YIELD`/`EXIT` 等）。关键约束写在类型注释里：`MALLOC` **只有 `size` 和 `saveAs`，绝无寿命字段**（`sys_alloc` 不被告知寿命）。
  - `SyscallInstr` 通过 `Exclude<LoadedInstr['instr'], ...>` 从微指令中**排除** `CALL`/`RETURN`/`TOUCH`/`SLEEP`/`YIELD`/`EXIT` 等非总线指令，得到解释器交给宿主桥的精确系统调用子集。`SyscallStepStatus` 三态：`ADVANCE`（同步完成，含非阻塞 EAGAIN 返回 -11）/ `BLOCKED`（已挂起，`pc` 不推进）/ `RETRY_OOM`（本次 `sysAlloc` 失败，按 3.5.3 进入 20 tick 固定重试）。
- **`AllocDecision` 与 `DecisionReason`**：`AllocDecision` 包含目标区 `targetZoneId`、单源寿命字段 `lifeClassUsed`（内存层建页/选页过滤只认这个字段，杜绝“选区用一个寿命、建页用另一个寿命”）、原因码 `reasonCode`、给人看的理由 `reasonText` 和各候选区亲和分 `zoneScores`。8 个原因码（`RC_STACK_INFRA` 到 `RC_STARVE_FAIL`）让右侧决策日志能把每次分配为什么落在这个区讲清楚。
- **`PolicySwitches`**：5 个布尔开关（`enable_behavior_trace`、`enable_online_profile`、`enable_anchor_bind`、`enable_context_cluster`、`enable_compaction`），用精确 `keyof` 强类型而非 `Record<string, boolean>`，开关名拼错直接编译报错。

#### （4）跨模块接口契约（接口在 01，实现在各组）

| 接口 | 谁实现 | 谁调用 | 核心方法/字段含义 |
| --- | --- | --- | --- |
| `IMemoryManager` | 03 `MemoryManager` | 01 `kernel.ts`、02 栈/块请求、04 syscall/DMA | `sysAlloc`/`sysFree`/`pinBufferForDma`/`completeDmaIo`/`releaseNaturalByTimer`/`kernelFreeInternal`/`releaseProcessResources`/`pushQueue`/`popQueueForReceiver`/`compact`/`getRenderSnapshot`/`getMetricsSnapshot`/`getZoneSummaries`/`recordMacroOomReject`/`verifyInvariants` 等；注释明确各方法调用时机与幂等约束（另 03 具体类 `MemoryManager` 还暴露 `getFingerprintState()`、`touchBlock()` 等供 01 总装与指纹模块调用） |
| `IPolicyEngine` | 03 `PolicyEngine` | 01 `kernel.ts`（总装层） | `onKernelEvent`（策略/画像**唯一事件入口**）、`decide`（选区裁决）、`onTick`（周期整理建议）、`getEstimateForPid`、`getEstimateForContext`、`getProfileStats`（另 03 具体类 `PolicyEngine` 暴露 `getFingerprintSummary()`、`getZonesConfig()`、`getAllContextDebugInfos()` 等供指纹与快照使用） |
| `MemoryDeps` / `ProcessPageTableHandle` | 01 `kernel.ts` 构造注入对象 | 03 `MemoryManager` 消费 | 03 不反向 import 01/02/04 内部文件，需要的外部能力全部由 01 注入：`poolMode`（`GLOBAL`/`G3_QUOTA`/`LIFETIME_ZONES`）、`fallbackZoneId`、`getPolicySwitches`、`emitMonitorEvent`、`decideAllocation`、`reclaimCleanPageCache`（回调 04 页缓存 LRU 先删索引再释放）、`getProcessPageTable`、`getCurrentAllocCallOrdinals`、`isAnchorReclaimEnabled`；`ProcessPageTableHandle.deferredMappingCount` 是延迟映射计数的全系统唯一存储处（PCB 不再存同名字段） |
| `ExecHost` | 01 `kernel.ts` 的 `createExecHost()` 绑定桥闭包 | 04 `interpreter.ts`（**唯一依赖的宿主接口**） | 仅 5 个方法：`syscall(ctx, call)`、`sleep(ctx, ticks)`、`yieldUser(ctx)`、`touch(blockId)`、`reportMacroOomReject(sizeBytes)`。04 解释器因此不接触 `Kernel` 私有字段，也不直接改 03 的指标字段 |
| `KernelOptions` / `CurrentAllocOrdinalQuery` | 01 定义，外层调用方传入 | 01 `Kernel` 构造 | `backgroundDaemons`（默认 `true`，全回收测试传 `false` 用裸内核夹具）；`decideAllocationOverride`（G5 先知参考组的唯一注入点，第 4 参 `queryCurrentOrdinals` 按 `allocSiteId` 查 `{logicalTaskOrdinal, siteCallOrdinalInTask, refTick}` 三元组） |

- **辅助函数 `buildAllocSiteId(func, siteTag)`**：`types.ts` 额外导出的纯函数，固定格式 `func + '@' + siteTag`，统一“站点身份”字符串格式，供固定 `siteTag` 与计算导出站点常量拼接使用。

### 3.3 如何实现契约冻结与“文档=代码”防漂移

1. **冻结纪律**：
   - D1–D4 软冻结期：只允许经 01 评审后**新增可选字段或新类型**，禁止改已有字段名、改类型或删字段；
   - D5 起硬冻结：非致命编译错误不得改契约；确需变更走四人确认并由 01 统一改 `types.ts` 后跑全量门禁。
2. **编译期强约束**：根 `tsconfig.json` 开启 `strict: true`、`noUncheckedIndexedAccess: true`（数组下标访问类型自动带 `| undefined`，逼开发者处理越界），配合边界扫描禁止显式 `any` 与 `@ts-ignore`。
3. **AST 契约比对测试（`tests/integration/contract.test.ts`）**：
   - 测试直接读取设计方案 `.md` 正文中的所有 ` ```ts ` 代码块，用 7 个锚点标记（`export type TaskState`、`export type ZoneId`、`export interface SlabPageInfo`、`export type AllocChannel`、`export type DecisionReason`、`export type MicroInstr`、`export interface IMemoryManager`）各定位唯一代码块；
   - 用 `ts.createSourceFile` 解析设计方案代码块和实际 `types.ts`，通过 `ts.createPrinter({ removeComments: true, newLine: LineFeed })` 把顶层 `interface` 和 `type` 声明打印成规范化字符串后做深度相等比对；
   - **效果**：只要有人改了 `types.ts` 却没改设计方案（或反过来），`npm test` 立即失败。同时允许 `types.ts` 额外导出函数（如 `buildAllocSiteId`）而不影响类型声明比对。
4. **指标字段穷尽证明（`batch_entry.ts`）**：`METRIC_KEYS` 常量数组配合编译期类型工具 `ExpectExactUnion<typeof METRIC_KEYS[number], keyof MetricsSnapshot>` 做双向子集检查——`MetricsSnapshot` 新增字段若忘了同步进 `METRIC_KEYS`（或写错列名），`tsc` 会把 `true` 赋给 `never` 直接报错，保证实验数据列集合永不与指标快照脱节。

---

## 4. 产物②：确定性随机源 `src/core/prng.ts`

### 4.1 含义与实现原则

仿真要求**同一颗种子在 Windows、macOS、不同 Node 版本或不同 worker 线程里跑出完全相同的序列**。`Math.random()` 的种子不可控且实现随引擎而异，因此全项目（`src/core`、`src/world`、`src/ui`）禁用 `Math.random()`，统一使用 01 编写的 `prng.ts`。它只有 49 行、零依赖、所有步进都在 **32 位整数域**完成（`|0`、`Math.imul`、`>>>`），不受 IEEE-754 双精度浮点中间乘积舍入差异影响。

### 4.2 五个导出函数详解与用法

| 函数签名 | 返回值 | 实现原理与使用注意 |
| --- | --- | --- |
| `mulberry32(state: number): number` | 下一个 32 位无符号状态整数（`>>> 0` 归一） | 经典 mulberry32 算法：先加 `0x6D2B79F5`，再用两次 `Math.imul` 乘 `value \| 1`、`value \| 61` 配合右移异或（`>>>15`、`>>>7`），最后右移 14 位异或。这是**纯函数**：相同 `state` 必得相同结果，不在模块内保存全局变量 |
| `nextRandom(state: number): { state: number; value: number }` | `{state: 新状态, value: 0~1 浮点}` | 内部调用 `mulberry32(state)` 得到新状态，`value = next / 0x100000000`（即除以 $2^{32}$，严格落在 `[0, 1)`）。**调用方必须保存返回的新 `state`**，下次继续传入，否则永远得到同一个数 |
| `randomInt(state: number, min: number, max: number): { state: number; value: number }` | `{state: 新状态, value: 闭区间整数}` | 先校验 `min`、`max` 都是整数且 `max >= min`，否则立即抛 `RangeError`（防止参数写错悄悄产生错负载）；整数采样用 `min + Math.floor(value * (max - min + 1))`，两端闭区间均可取到 |
| `mixLogicalSeed(rootSeed: number, arrivalSeq: number, spawnOrdinalWithinTask: number = 0): number` | 32 位无符号子种子 | v2.5.5 三输入整数混合：以黄金分割常数 `0x9E3779B9` 异或 `rootSeed` 起步，依次与 `arrivalSeq`（乘 `0x85EBCA6B`）、`spawnOrdinalWithinTask`（乘 `0xC2B2AE35`）做 `Math.imul` 混合并右移 13/16 位雪崩。用于给每个任务/派生执行流派生**互相独立**的 `rngState` |
| `hashText(text: string): number` | 32 位无符号哈希 | 标准 32 位 FNV-1a 字符串哈希（偏移基 `2166136261`、素数 `16777619`），用于把静态字符串键散列为整数键，不承担密码学安全 |

**为什么不拿 `kseId` / `utid` 当随机种子**：运行期的 `kseId` 取决于运行时创建顺序，并发、重试或开关变化都可能让同一个逻辑任务分到不同的 `kseId`；而 `(rootSeed, arrivalSeq, spawnOrdinalWithinTask)` 是**逻辑计划里的稳定坐标**（对应逻辑序号编码 `arrivalSeq * 1048576 + spawnOrdinalWithinTask`，把非负序号映射到不冲突的数域），无论谁先被调度、第几次重试，派生出的子种子恒定。

```ts
import { nextRandom, randomInt, mixLogicalSeed } from '../src/core/prng';

// 1. 为第 5 个到达任务（arrivalSeq=5）的第 0 个派生流生成独立随机状态
let rngState = mixLogicalSeed(2026001, 5, 0);

// 2. 采样一个 [10, 50] 的整数（例如块大小档位）
const r1 = randomInt(rngState, 10, 50);
rngState = r1.state; // 必须推进并保存新状态
console.log(r1.value);

// 3. 再取一个 [0,1) 浮点
const r2 = nextRandom(rngState);
rngState = r2.state;
```

---

## 5. 产物③：内核总装 `src/core/kernel.ts`

### 5.1 含义：什么是“内核总装”（约 2868 行）

`kernel.ts` 中的 `Kernel` 类是**组合根（Composition Root）**：它本身不重新发明调度算法、内存页分配算法或系统调用业务逻辑，而是把 02、03、04 写好的模块**按正确的依赖关系组装起来，并以唯一合法的时序驱动它们运转**。它在整个工程里的位置如下：

```text
调用方（04 UI 渲染进程 / 01 runBatch / 01 集成测试）
                 │  调用公开方法（loadScenario / step / snapshot / setKConfig ...）
                 ▼
        ┌──────────────────┐
        │  Kernel（01 总装）│  ← 持有子系统实例、管理配置 cfg、维护 currentTick 与事件总线
        └────────┬─────────┘
   ┌─────────────┼──────────────────────┐
   │ 实例化并调用 │  注入 MemoryDeps / 回调 │  绑定 ExecHost 桥闭包（5 方法）
   ▼             ▼                        ▼
02 子系统       03 子系统                04 子系统
ProcessTable   MemoryManager           VirtualDevices / syscall 执行函数
ThreadTable    PolicyEngine            NaturalFreeTable / PendingSpawnQueue
Scheduler      （选区/画像/内存账本）     WorldBridgeState / Interpreter
UltDispatcher                           （解释器只拿到 ExecHost，不碰 Kernel 内部）
SyncIpc
```

> **边界提醒**：`ProcessTable`、`Scheduler` 内部怎么实现 RR/PRIORITY 归 02；`MemoryManager` 内部怎么管 FreePool/Slab/页表/defrag 归 03；`PolicyEngine` 内部怎么学习画像与算寿命概率归 03；`syscall.ts` 里每种系统调用怎么处理、`devices.ts` 磁盘网络怎么转、微指令怎么解码归 04。01 在 `kernel.ts` 里负责的是**对象创建、依赖注入、调用时机、事件路由和跨模块状态对账**。

### 5.2 构造参数 `KernelInitOptions`（`new Kernel(options)` 或 `createKernel(options)`）

`KernelInitOptions` 继承自 `KernelOptions`，所有字段可选，不传时走确定性默认值：

| 字段 | 类型 / 默认值 | 含义 |
| --- | --- | --- |
| `rootSeed` | `number`，默认固定种子 | 根随机种子；后续逻辑任务子种子均由它混合派生 |
| `cpuCount` | `number`，默认 `8` | 模拟 CPU 核数（对应多核一级调度槽位数） |
| `totalFrames` | `number`，默认 `4096` | 物理页片总数（64×64 = 4096 片 4KB 页） |
| `quantumTicks` | `number` | 一级调度时间片长度（tick 数） |
| `schedulerAlgorithm` | `'RR' \| 'PRIORITY'`，默认 `'RR'` | 内核级 KSE 调度算法选择（算法实现归 02） |
| `kConfig` | `2 \| 3 \| 5`，默认按组推断（一般 3） | 寿命标签区数量档位；未显式传时 `G4_K2`→2、`G4_K5`→5，其余→3 |
| `policyGroup` | `string` | 策略组标识（如 `G4_OURS`、`G1`/`G2`/`G3`/`G6` 等预设组名，预设定义在 03） |
| `policySwitches` | `Partial<PolicySwitches>` | 可选局部开关覆盖（用于单开关消融实验，只改指定开关而不换整组身份） |
| `scenarioId` | `ScenarioId` | 构造后希望关联的场景标识 |
| `backgroundDaemons` | `boolean`，默认 `true` | 是否创建后台内核守护任务（全回收裸内核夹具测试传 `false`） |
| `decideAllocationOverride` | 函数（可选） | G5 先知参考分配裁决闭包（由 `tools/` 外层构造后注入，`src/` 内绝不引用 `oracle_policy.ts`） |
| `samplePhaseTrace` | `boolean` | 相位轨迹采样开关 |

### 5.3 内部如何实现装配与解耦

#### （1）子系统统一重建 `rebuildKernelState()`

内核在构造和切换场景/策略/K 值/CPU 数时会调用私有方法 `rebuildKernelState()`，统一实例化并重置八大子模块句柄：

- 03 的 `MemoryManager`（`this.memory`）、`PolicyEngine`（`this.policy`，构造时按 `policyGroup` 调 03 的 `getPolicyPreset` 解析预设开关并应用 `policySwitches` 覆盖）；
- 02 的 `ProcessTable`（`this.processes`）、`ThreadTable`（`this.threads`）、`Scheduler`（一级调度）、`UltDispatcher`（二级 UCB 调度）、`SyncIpc`（同步与 IPC 配合）；
- 04 的 `VirtualDevices`（虚拟设备与页缓存/IRQ 队列）与 `WorldBridgeState`（世界计划与逻辑分配任务索引）；
- 同时创建世界运行时辅助结构（04 的 `NaturalFreeTable`、`PendingSpawnQueue`）与 01 自己的决策日志环形缓冲、UI 事件环形缓冲（上限 500 条）、在线激励参数（到达率千分比、寿命比例千分比默认 1000）。

这样做的好处是：**切换策略组或 K 配置时可以从干净状态整体重建，不残留上一个策略的内存块、页表或线程状态**，保证同种子可复现。

#### （2）`MemoryDeps` 依赖注入（03 不反向依赖任何人）

01 创建 `MemoryManager` 时把 `types.ts` 定义的 `MemoryDeps` 作为构造参数传入，具体接线如下：

- `poolMode`：根据策略预设映射为 `'GLOBAL'`（G1/G2/G6 全局混放）、`'G3_QUOTA'`（G3 配额）或 `'LIFETIME_ZONES'`（G4/A 组寿命分区）；`fallbackZoneId` 在 K=2 时取 `Z_SLOW`，K=3/5 时取 `Z_NORMAL`；
- `emitMonitorEvent: (ev) => this.emitKernelEvent(ev)`：03 上报事件的唯一出口；
- `decideAllocation`：绑定到策略引擎的裁决调用（若构造传了 `decideAllocationOverride`，则优先走注入的覆盖闭包）；
- `reclaimCleanPageCache`：桥接到 04 设备层的干净页缓存按 LRU 回收接口（**04 内部先删 `pageCache` 索引再调 03 释放**，01 只负责把函数传过去）；
- `getProcessPageTable(pid)`：返回指向 PCB 内部同一个 `pageTable` Map、`pfnToVpn` Map、`vpnBitmap` 数组引用的 `ProcessPageTableHandle`（共享引用而非拷贝，03 改页表时 02 的 PCB 同步可见）；
- `getCurrentAllocCallOrdinals(allocSiteId)`：优先查当前 `activeSyscallCtx` 的 `bridgeCallKey` 世界任务三元组，否则读当前脚本上下文的 `logicalTaskOrdinal`、`siteCallCounts` 与 `currentAllocRefTick`；普通策略组不会读它，只有 G5 桥用。

#### （3）Monitor 事件单路分发 `emitKernelEvent(ev)`

所有内核监控事件严格只走这一条总线：

1. 先调用 `this.policy.onKernelEvent(ev)` **一次**（由 03 的 `PolicyEngine` 内部转发给它的行为监控器与画像库）；
2. 再把 `ev` 推入 `this.uiEvents` 供界面订阅（超过 500 条时删去最旧部分，并同步取最后 200 条给快照）；
3. 若是 `ALLOC`/`FREE` 事件，累加 `allocEventCount`/`freeEventCount` 计数器（供 `snapshot()` 回填指标）。

**为什么严禁绕过 `onKernelEvent` 直接调 Monitor**：如果总装层直接调一次 Monitor、03 内部又调一次，同一笔 ALLOC/FREE 会被记两次寿命样本，32 槽滑窗统计直接失真。单路总线从结构上消灭了“双喂样本”。

#### （4）`ExecHost` 宿主桥与系统调用分发

`createExecHost()` 返回一个只含 5 个闭包的对象，交给 04 的解释器执行指令时回调：

| `ExecHost` 方法 | 01 桥接到哪里 | 行为要点 |
| --- | --- | --- |
| `syscall(ctx, call)` | 私有方法 `handleSyscall(ctx, call)` → 04 `syscall.ts` 的 `executeInstruction` / `resumeBlockedCall` | 进入前暂存并设置 `activeSyscallCtx`（供 03 分配时反查当前调用序号与 `refTick`）与 `activeExec`，`finally` 中恢复原值（异常安全，支持嵌套调用栈还原）；返回 `ADVANCE`/`BLOCKED`/`RETRY_OOM` |
| `sleep(ctx, ticks)` | 私有 `sleepContext` → 02 调度挂起接口 | 用户态 `SLEEP`：写 `blockReason='SLEEP'`、`blockUntilTick = now + ticks`；ULT/Fiber 只挂起当前 UCB，**不连带阻塞宿主 KSE**；MALLOC 20 tick 重试也走它 |
| `yieldUser(ctx)` | 私有 `yieldContext` | 用户态主动让出：ULT/Fiber 回各自就绪队列，KSE 让出剩余预算，**不计入内核上下文切换次数** |
| `touch(blockId)` | `this.memory.touchBlock(blockId, currentTick)` | `blockId > 0` 才调用（0 或不存在句柄幂等 no-op），刷新最近访问时间供寿命画像与 LRU 使用 |
| `reportMacroOomReject(sizeBytes)` | `this.memory.recordMacroOomReject(sizeBytes)` | 仅在解释器判定一次宏观分配彻底失败（按 3.5.3 固定重试全败）时上报一次 OOM，由 03 统一记账 |

### 5.4 `step` 与 `stepOneTick()`：单 tick 固定阶段序（确定性核心）

外部调用 `kernel.step(n)`（默认 `n = 1`）就是连续执行 `n` 次 `stepOneTick()`，中间不插入任何墙钟判断或随机外部事件。测试 `determinism.test.ts` 专门验证了**一次 `step(n)`、连续 `n` 次 `step(1)`、不规则分块步进、5x 步长以及两个 `Kernel` 实例交替步进，最终运行指纹全部一致**。

每次 `stepOneTick()` 先把全局时钟 `currentTick` 加 1，然后严格按以下顺序执行：

| 阶段 | 调用的内部方法 | 干什么、为什么排在这个位置 |
| --- | --- | --- |
| **① 自然到期释放桶** | `processNaturalFree(tick)` | 取出 04 `NaturalFreeTable` 本 tick 到期项（`takeDue` 先删 Map 键并按 `seq` 升序排好，保证顺序确定）。释放前校验块存在、未释放且 `handleHolders` 仍含目标持有者标签（防止误释放已转手块）；若因 DMA 钉住等原因释放失败，重新排到 `tick + 20` 再试（并标记 `requeued` 防止误清变量）。**先腾资源再让新任务到达** |
| **② 计划到达与投递** | `deliverScheduledWorldArrivals(tick)` | 处理 `createAtTick` 到期建进程、绑定世界通道（`WORLD_CHANNEL` 复用代表主 KSE、不占常规 CPU 就绪队列，如 S4 精确 2 KSE、S6 精确 1 KSE）、批次首次逻辑分配投递（`execWorldLogicalAlloc`）、`spawnPlan` 到期派生及初始线程规格 `InitialThreadSpec` 落实 |
| **③ 存量重试与在线激励** | `processRetries(tick)`；按需 `injectOnlineArrival(tick)` | 处理世界层存量 OOM 重试、`pendingSpawnQueue` 队首每 **20 tick** 一次的栈不足重试、主 KSE 缺栈补挂（`tryAttachMainStacks`）。若用户调过到达率或寿命比例滑块（≠1000‰），按倍率注入额外在线激励任务 |
| **④ 常规睡眠唤醒** | `wakeSleepingEntities(tick)` | 唤醒 `blockReason === 'SLEEP'` 且 `blockUntilTick === tick` 的执行实体，转入就绪。**严格跳过 `WORLD_CHANNEL` 与 `blockUntilTick = -1` 的无限期阻塞**（防误唤醒无限期等待锁的流） |
| **⑤ 外设与策略周期** | `advanceDevicesAndPolicy(tick)`（内含守护 tick `runDaemonTick`） | 推进 04 磁盘/网络外设队列：磁盘 IRQ1 到期解钉（DMA unpin、延迟映射收尾）并唤醒等待者、网络 IRQ2 收集完成并唤醒；运行后台守护 `kflushd`（写回）/`kreclaimd`（回收扫描）周期任务；调用 `policy.onTick(tick)` 获取 03 策略整理建议 |
| **⑥ 多核两级调度执行** | `scheduleAndRun(tick)` → `runCarrierHostTick` / `runKseUserTick` / `stepExecution` | 先跑一级 KSE 调度（选核、结算切换债 `kernelDebtTicks` 与时间片 `remainingQuantumTicks` 同步扣减、1:1 偿还内核债务），对承载 UCB 的 KSE 再跑 02 的二级 UCB 调度与解释器指令执行；处理载体连带阻塞（carrier block cascade）与实时截止期统计 |
| **收尾对账** | `finishTickBookkeeping(tick)` | 根据所有子流状态派生 `PCB.state` 五态（含互斥锁状态联动 `refreshPidStatesAndMutexes`）；累计 IO 阻塞千分比与无空闲片积分采样；每 20 tick 发一次 `SCHED_STAT` 事件；调用内存 `onTick` 指标采样并按需记录相位轨迹 |

**守护进程防碰撞细节**：`backgroundDaemons: true` 时创建两个内核守护（`kflushd` 首醒 tick=100、`kreclaimd` 首醒 tick=200），使用远离普通用户 PID 的固定高位 PID `900001` / `900002`，以及专用 `arrivalSeq`（`99_000_001` / `99_000_002`），保证它们的逻辑任务序号与业务任务绝不冲突。

### 5.5 `Kernel` 公开 API 使用手册

以下是 01 `kernel.ts` 对外暴露的主要公开方法（也是 04 UI 和测试调用的接口面）：

#### A. 场景装载与生命周期控制

| 方法 | 说明 |
| --- | --- |
| `loadScenario(scenarioId: ScenarioId, seed?: number): void` | 若传 `seed` 则更新根种子；结合当前到达率/寿命比例滑块参数调用 04 `buildScenarioPlan` 生成确定性场景计划，再交给 `loadScenarioPlan` |
| `loadScenarioPlan(plan: ScenarioPlan): void` | 缓存计划、重建全部内核子系统状态（清空时钟、线程、锁与已关闭世界任务集合），把计划装入世界桥索引并投递 `tick=0` 批次 |
| `loadT1Fixture(model: 'KLT'\|'ULT'\|'LWP'\|'FIBER', lwpN?: number): void` | 装载 T1 全形态专项夹具（16 执行流在四种承载模型下的栈与切换实验） |
| `reset(seed?: number): Kernel` | 复位内核（可换种子），返回 `this` 便于链式调用 |
| `loadScript(name: string, instrs: MicroInstr[]): void` | 向解释器脚本表注册一段微指令脚本，供手工注入或测试调用 |

#### B. 仿真推进与状态查询

| 方法 | 说明 |
| --- | --- |
| `step(ticks = 1): void` | 精确推进 `ticks` 个模拟周期（按 §5.4 固定阶段序） |
| `getConfig()` | 返回当前生效配置只读视图（场景 ID、`rootSeed`、`policyGroup`、`kConfig`、`cpuCount`、调度算法、`quantumTicks`、`totalFrames` 等） |
| `getMetricsSnapshot(): MetricsSnapshot` | 汇总返回期末指标快照（41 项数值指标；`phaseFlipLag*` 三个字段在无头离线评测前由内核默认置 `-1`） |
| `snapshot()` | 生成 UI 全量只读聚合快照：当前 `tick`、`config`、`processes`、`kses`、`ucbs` 列表、`memory`（含 03 渲染快照 + `owner` + `freePoolFrames`）、`metrics`（额外回填 `allocCount`/`freeCount`）、`zoneConfigs`、`zoneSummaries`、`cpuSlots`（每个核当前运行的 KSE 标签，空闲显示 `IDLE`）、最近 200 条 `decisionLog`、`lifeContexts`、`profiles` 画像统计、最近 200 条 `recentEvents` |
| `getRenderExtras()` | 直接复用 `snapshot()`，只挑出前端侧栏与图表需要的 7 个字段返回（`decisionLog`、`lifeContexts`、`profiles`、`cpuSlots`、`recentEvents`、`zoneSummaries`、`zoneConfigs`），避免维护两套聚合逻辑导致数据不一致 |

#### C. 在线参数调整（切换策略/K 值/调度器时如何保留现场）

| 方法 | 实现方式 |
| --- | --- |
| `setPolicyGroup(groupId: string, switchesOverride?: Partial<PolicySwitches>): void` | 切换策略组或覆盖开关，内部走 `rebuildPreservingScenario()`：基于当前场景计划与根种子重建子系统，使新策略在同一负载计划下干净对比 |
| `setKConfig(k: 2 \| 3 \| 5): void` | 切换寿命区数量档位（2/3/5），同样经 `rebuildPreservingScenario()` 重建 |
| `setSchedulerAlgorithm(a: 'RR' \| 'PRIORITY'): void` | 切换一级内核调度算法 |
| `setCpuCount(n: number): void` | 修改模拟 CPU 核数并重建 |

#### D. 手工线程/进程操作与在线激励（支撑工作台交互）

- **创建与退出桥接口**（01 负责装配栈块检查、序号分配与事件发送，具体 PCB/KSE/UCB 创建和锁处理调用 02，物理栈块调用 03）：
  `createKlt(pid, scriptFunc, seed?)`、`createUlt(pid, boundKseId, scriptFunc, seed?)`、`createFiber(pid, boundKseId, scriptFunc, seed?)`、`spawnLwp(pid, scriptFunc)`、`spawnKthread(scriptFunc, pid?)`、`spawnUcb(pid, carrierKseId, model, scriptFunc)`、`createKthreadInPid`（内部）及 `terminateKse(kseId)`、`terminateUcb(utid)`、`terminateProcess(pid)`、`releaseProcessResources(pid)`。
- **在线激励注入**（模拟人在运行时给系统加压或换负载结构，供工作台按钮调用）：
  `injectShortLifeBurst()`（注入短寿命突发负载）、`injectUnknownProgram()`（注入未知行为模式程序并返回标识）、`injectDiskHighLoad()`（注入磁盘高负载）。
- **参数滑块与手动整理**：
  `setArrivalRateMultiplier(permille)`（设置到达率倍率千分比，1000 为基准）、`setLifeRatioPermille(permille)`（设置短寿比例千分比）、`runManualCompact()`（手动触发一次内存合并腾空并返回 `CompactReport`）。
- **分配与内核债务底层入口**（供内部桥与专项测试调用）：
  `allocate(request: KernelAllocRequest): AllocOutcome`、`scheduleNaturalFree(blockId, plannedFreeTick, ownerTag)`、`chargeKernelDebt(kseId, ticks)`、`chargeGlobalDebt(ticks)`。

#### E. 不变量自检

- `verifyInvariants(mode: 'fast' | 'deep' = 'fast'): string[]`：调用 03 内存不变量检查并合并内核级不变量，返回错误描述列表（空数组代表通过）。
- `verify(): string[]`：执行一次完整的 deep 级自检（`runBatch` 单局结束时会调用一次，日常每帧调用开销大，故跑批只在单局末尾调一次，符合方案 §13.2）。

### 5.6 代码使用示例

在仓库根目录可用 `npx tsx` 直接运行下面的脚本（保存为 `.ts` 临时文件或放到 `scripts/` 旁运行）：

```ts
import { Kernel, createKernel } from './01_组长_架构与内核/src/core/kernel';

// 方式一：类构造；方式二：工厂函数 createKernel({...})，两者等价
const kernel = new Kernel({
  rootSeed: 2026001,
  cpuCount: 8,
  schedulerAlgorithm: 'RR',
  kConfig: 3,
  policyGroup: 'G4_OURS',
  backgroundDaemons: true,
});

kernel.loadScenario('S2', 2026001); // 装载 S2 场景计划

kernel.step(100);                   // 先推进 100 tick
const runningBefore = kernel.snapshot().processes.length;

kernel.setPolicyGroup('G4_OURS');   // 需要切对照组时可用 setPolicyGroup 重建保留场景
kernel.setArrivalRateMultiplier(1200); // 在线把到达率调到 1.2 倍（1200‰）
kernel.injectShortLifeBurst();      // 注入一次短寿突发激励

kernel.step(900);                   // 再推进 900 tick
const metrics = kernel.getMetricsSnapshot();
const snap = kernel.getRenderExtras(); // 侧栏/图表附加数据
const errors = kernel.verify();       // deep 不变量自检（空数组 = 通过）

console.log({ runningBefore, tick: kernel.getConfig(), admission: metrics.admissionRatePermille, cpuSlots: snap.cpuSlots.length, errors });
```

> 前端集成提示：按方案 §2.2，04 的 `src/ui/` 在 Electron **渲染进程内直接 `new Kernel(...)`** 并调用上述方法拿 `snapshot()`，高频仿真帧不经过 Electron IPC 序列化（零 IPC 帧开销）；只有原生另存对话框、消息框和菜单事件才走 §7 的 preload/IPC 桥。

---

## 6. 产物④：无头单局与确定性工具 `src/world/`

本目录只包含 01 负责的**单局批处理入口、批处理契约类型、运行指纹和跨机自检**。多局矩阵展开、`worker_threads` 池、CSV/MD/SVG 文件汇总与实验 CLI `tools/run_experiments.ts` **属于 04 的跑批器产物**（见《技术选型与四人分工.md》），它们内部会调用本节目的 `runExperimentJob` 来执行单局——因此本节不展开 04 跑批器的 CLI 参数表和 worker 内部打包细节。

### 6.1 `batch_types.ts`：无头批处理共享契约

定义 4 个核心类型，同时被 01 的无头入口、04 的跑批器和 01 的测试引用：

1. **`RunBatchOptions`**（`runBatch` 单局入参）：
   - 必填：`seed: number`（本局根种子）；
   - 可选及默认：`ticks = 20000`（单局推进时长）、`scenarioId = 'S1'`（场景 ID）、`groupId = 'G4_OURS'`（策略组名，支持 `G4_K2`/`G4_K5` 及 `G4_OURS__<变体>` 后缀）、`kConfig`（2/3/5，不传按组名解析）、`cpuCount`（默认 8）、`schedulerAlgorithm`（`'RR' | 'PRIORITY'`）、`policySwitches`（`Partial<PolicySwitches>`，只覆盖指定开关不改组身份）、`backgroundDaemons`（默认 `true`）、`lwpN`（T3 静态 LWP 载体数）、`t1Model`（`'KLT' | 'ULT' | 'LWP' | 'FIBER'`）、`decideAllocationOverride`（由 `tools/` 外层注入的 G5 裁决闭包）、`samplePhaseTrace`（是否附带逐 tick 寿命档轨迹）。
2. **`ExperimentJob`**：一条矩阵实验任务描述（`groupId`、`scenarioId: ScenarioId | 'T1' | 'T2' | 'T3'`、`seed`、可选 `ticks`/`kConfig`/`schedulerAlgorithm`/`cpuCount`/`variantTag`/`lwpN`/`t1Model`）。全部是普通可序列化字段，可以通过 `workerData` / `postMessage` 在 `worker_threads` 间结构化克隆传输。`variantTag` 用来区分同一 `(groupId, scenarioId, seed)` 下的不同变体（如 `KLT`、`PRIORITY`、`N=4`）。
3. **`ExperimentRow`**：一条单局跑完的扁平结果行——7 个标识/指纹字段（`groupId, scenarioId, seed, variantTag, kConfig, schedulerAlgorithm, run_fingerprint`）+ `MetricsSnapshot` 全部 41 个数值字段，共 **48 列**。
4. **`BatchResult`**（`runBatch` 返回值）：
   - `seed`、`ticks`（实际执行 tick 数）；
   - `fingerprint` 与 `run_fingerprint`（两者同值双写，兼容桌面自检字段名与 CSV 字段命名）；
   - `metrics: MetricsSnapshot`（期末指标快照，S6 的三个相位翻转滞后字段已用离线轨迹覆盖）；
   - `invariantErrors: string[]`（`kernel.verify()` 的 deep 自检错误列表，空数组 = 通过）；
   - `phaseTrace?`（`{tick, lifeClass, behaviorTag}[]`，S6 默认附带，其他场景传 `samplePhaseTrace: true` 时附带）。

### 6.2 `batch_entry.ts`：单局执行入口与离线指标计算

#### 核心导出函数

| 函数 | 签名与重载 | 用途与实现要点 |
| --- | --- | --- |
| `runBatch` | `runBatch(seed, ticks?, legacyOptions?)` 或 `runBatch(options: RunBatchOptions)` | 跑一局并返回 `BatchResult`。支持早期三参旧签名与现行单对象签名（内部归一为 `RunBatchOptions`）。每次调用都 `new Kernel` 独立实例，不共享任何可变状态，可在 worker 中并行调用 |
| `runExperimentJob` | `runExperimentJob(job: ExperimentJobInput, decideAllocationOverride?): ExperimentRow` | 执行一条 `ExperimentJob` 并直接返回 48 列扁平 `ExperimentRow`；供 04 跑批器的工作线程调用 |
| `computeKernelFingerprint` | `computeKernelFingerprint(kernel: Kernel): string` | 从 `kernel.memory.getFingerprintState()` 与 `kernel.policy.getFingerprintSummary()` 取内存状态与有序画像摘要，交给 `computeRunFingerprint` 计算 16 位指纹 |
| `computePhaseFlipLags` | `computePhaseFlipLags(trace, durationTicks): { phaseFlipLag1Ticks, phaseFlipLag2Ticks, phaseFlipLagMeanTicks }` | **S6 相位翻转滞后的纯离线计算**（在评测外层算，绝不传给 `policy/` 影响策略决策） |
| `resolveKernelGroup` | `resolveKernelGroup(groupId, kConfig?) => { policyGroup, kConfig }` | 把 CSV/矩阵组名还原为内核参数：剥离 `__` 后的实验变体后缀（如 `G4_OURS__N2` → `G4_OURS`）；`G4_K2`/`G4_K5` 实际都用 `G4_OURS` 策略组，只把 K 改为 2/5（显式 `kConfig` 优先）；其余组默认 K=3 |
| `METRIC_KEYS` | `readonly (keyof MetricsSnapshot)[]`（41 个键） | 固定 41 项指标的规范顺序，是 CSV 数值列序与汇总顺序的唯一来源；配 `ExpectExactUnion` 做编译期穷尽证明 |
| `isScenarioId` / `normalizeT1Model` | 类型守卫 / 规范化函数 | 校验字符串是否为合法场景 ID；把 T1 模型名大小写不敏感地规范为 `KLT`/`ULT`/`LWP`/`FIBER`，非法输入立即抛错防止静默跑错夹具 |

#### `runBatch` / `runExperimentJob` 内部三步流程

1. **`prepareKernel`（准备独立内核与场景夹具）**：
   - 先 `resolveKernelGroup` 解析基组与 K，取默认参数（`ticks=20000`、`cpuCount=8`、调度默认 `'RR'`；T2 若未显式传调度算法，从 `variantTag` 为 `PRIORITY` 推导否则 `'RR'`）。
   - 先 `new Kernel({...})` 时**不自动加载默认场景**，再按场景类型精确装载对应计划，避免重复重建：
     - `T1`：调 `kernel.loadT1Fixture(model, lwpN)`（`t1Model` 优先，否则把 `variantTag` 规范化为模型名）；
     - `T3`：以 S3 混合多线程计划为底座，把其中 LWP 载体组 `s3_lwp` 的载体数改为 `N`（优先 `lwpN`，否则 `variantTag === 'N=4'` 取 4、其余默认 2，最小钳制为 1），再 `loadScenarioPlan`；
     - `T2`：复用 S3 混合负载计划（区别只在一级调度算法 `RR` vs `PRIORITY`）；
     - 其余正式场景 `S1`–`S6`、`H-S1`、`H-S2`：校验 `isScenarioId` 后调 `kernel.loadScenario(targetScenario, seed)`。
2. **`advanceAndCollect`（逐 tick 推进与相位采样）**：循环 `ticks` 次调用 `kernel.step(1)`。若是 `S6`，每 tick 结束时刻调用 `kernel.policy.getEstimateForContext(SITE_S6_BIZ, false, false, kernel.tick)` 查询策略对 S6 业务站点的当前寿命估计档，写入离线轨迹数组（逐 tick 采样保证不漏掉短暂相位，轨迹只用于事后算翻转滞后）。
3. **`finishMetrics` 与收尾**：先取 `kernel.getMetricsSnapshot()`；若是 S6，用 `computePhaseFlipLags` 的结果覆盖三个 `phaseFlipLag*` 字段；再计算 16 位运行指纹、`kernel.verify()` 不变量自检，组装返回对象。

#### S6 相位翻转滞后离线口径（方案 §8.2）

`computePhaseFlipLags(trace, durationTicks)` 规则严格写死：

- 场景两次相位切换时刻：第一次 `t_switch = 5000` 目标档为 `'FAST'`；第二次 `t_switch = 12000` 目标档为 `'SLOW'`。
- 对每次切换，从 `t_switch` 起向后找**首个**满足“在 `[t, t+99]` 连续 100 个 tick 的估计 `lifeClass` 全部等于目标档”的起点 `t_stable`（搜索上限为 `durationTicks - 100`，保证窗口完整落在仿真时长内，允许滑窗排空过渡期）。
- 滞后 = `t_stable - t_switch`；若直到仿真结束都没找到连续 100 tick 目标窗口，记 **`-1`（未翻转）**。
- 均值规则：两次都测到取 `Math.floor((l1 + l2) / 2)`；只测到一次取该次；两次都没翻转保持 `-1`。

#### 使用示例（直接用 tsx 跑无头单局）

```ts
import { runBatch, runExperimentJob } from './01_组长_架构与内核/src/world/batch_entry';

// 单局：种子 42 跑 S2、G4 策略、K=3、20000 tick
const res = runBatch({ seed: 42, scenarioId: 'S2', groupId: 'G4_OURS', kConfig: 3 });
console.log('指纹:', res.fingerprint, '准入率(‰):', res.metrics.admissionRatePermille, '不变量错误:', res.invariantErrors);

// K 敏感性变体：G4_K5 等价于 G4_OURS + K=5，输出 ExperimentRow 扁平行
const row = runExperimentJob({ groupId: 'G4_K5', scenarioId: 'S1', seed: 2026001, ticks: 2000 });
console.log(row.kConfig, row.run_fingerprint, row.durationTicks);
```

### 6.3 `fingerprint.ts`：跨机器运行指纹

- **含义**：用一个固定 16 位十六进制串概括“这台虚拟计算机跑完后的最终确定性状态”。只要两台机器上的指纹相同，就能证明内存分配轨迹、空闲池消长、OOM 拒绝与寿命画像学习过程高度一致。
- **输入状态接口**：
  - `MemoryFingerprintState`：`freePfns`（当前空闲页框号列表）、`aliveBlocks`（期末存活块 `{blockId, sizeBytes, zoneId, vaddr, pfns}` 列表）、`slabPagesRecycled`（全程 Slab 整片腾空回收次数）、`idleFrameSampleSum`（每 `SAMPLE_STRIDE=16` tick 采样的 `freePoolFrames` 累加积分）、`oomRejectCount`、`blocksFreedCount`；
  - `RunFingerprintState extends MemoryFingerprintState`：再加 `profileSummary`（画像库按 `contextKey` 字典序排序后的样本汇总串）。
- **实现步骤（`computeRunFingerprint`）**：
  1. **规范化排序（消除容器插入顺序差异）**：浅拷贝 `freePfns` 后用 `(a, b) => a - b` **数值升序**排序（不用 JS 默认字符串字典序，否则 `10` 会排在 `2` 前面）；`aliveBlocks` 拷贝后按 `blockId` 数值升序排序；每个块内部的 `pfns` 也拷贝后数值升序排列。全程不修改内核原数组。
  2. **拼接 7 段规范文本**：块内字段用 `:` 分隔（`blockId:sizeBytes:zoneId:vaddr:pfns`），各块串之间用 `;` 分隔；7 段之间用 `|` 分隔：空闲帧列表 `|` 存活块串 `|` `slabPagesRecycled` `|` `idleFrameSampleSum` `|` `oomRejectCount` `|` `blocksFreedCount` `|` `profileSummary`。
  3. **UTF-8 字节编码**：用 `new TextEncoder().encode(text)` 转成 UTF-8 字节流（含中文标签时也按 UTF-8 字节哈希，而非平台相关的 UTF-16 码元）。
  4. **双路 32 位 FNV-1a**：两路哈希器分别取偏移基 `0x811c9dc5` 和黄金分割常数 `0x9e3779b9`，对每个字节执行 `h = Math.imul(h ^ byte, 0x01000193) >>> 0`。
     - **为什么必须用 `Math.imul` 而不能写 `h * 16777619`**：普通 JS 乘法是双精度浮点，乘积超过 $2^{53}$ 后低 32 位会丢精度，导致不同 JS 引擎或优化级别算出不同哈希；`Math.imul` 保证精确 32 位整数乘法回绕。
  5. 两路各转 16 进制并 `padStart(8, '0')` 左侧补零到 8 位，拼成固定 **16 位小写十六进制**字符串（注意：它是 FNV-1a 指纹，**不是 SHA-256**）。

### 6.4 `selfcheck.ts`：跨机器一致性自检（桌面与 CLI 同源）

- **固定参数常量**（同时提供大小写两组别名 `SELFcheck_*` / `SELFCHECK_*` 方便引用）：
  - `SELFCHECK_SEEDS = [99, 100, 101]`（顺序固定，保证输出行序恒定）；
  - `SELFCHECK_TICKS = 10000`（每个种子跑 10000 tick）；
  - `SELFCHECK_CHUNK = 200`（每连续推进 200 tick 为一个分片）。
- **每局内核固定配置**：`rootSeed = seed`、`cpuCount = 8`、`schedulerAlgorithm = 'RR'`、`kConfig = 3`、`policyGroup = 'G4_OURS'`、`scenarioId = 'S1'`、`backgroundDaemons = true`。每个种子都 `new Kernel` 全新实例，跑完 50 个 200-tick 分片后用 `computeKernelFingerprint` 算指纹。
- **防 UI 卡死且不破坏确定性**：`computeSelfcheckLines(onProgress?)` 是 `async` 函数——每跑完 200 tick 调一次进度回调 `onProgress(completedTicks, 30000)`，随后 `await new Promise(r => setTimeout(r, 0))` 让出一次 JS 宏任务让界面有机会重绘进度条。
  - **为什么让出主线程不影响指纹**：模拟内核推进只看 `currentTick` 计数，从不读取墙钟时间；`setTimeout` 只决定事件循环何时接着算下一个 200 tick，不改变任何模拟事件顺序。代码中严禁出现 `Date.now`/`performance.now`/`Math.random`。
- **输出行格式**：`formatSelfcheckLine(seed, fingerprint)` 固定返回 `seed=<十进制> fingerprint=<16hex>`，共 3 行字符串数组。
- **使用入口**：
  - 命令行：在仓库根执行 `npm run selfcheck`（实际执行 `tsx scripts/selfcheck.ts`）。该薄包装脚本 stdout **严格只打印这 3 行**，出错时堆栈写 stderr 并以非 0 码退出，方便脚本用 diff 逐字符比对。
  - 桌面端：点击原生菜单 **“帮助 → 跨机一致性自检”**（发送 `self-fingerprint` 动作给 04 UI 订阅端，04 调用同一个 `computeSelfcheckLines` 并弹原生消息框展示 3 行结果）。

---

## 7. 产物⑤：Electron 桌面原生壳 `electron/`

### 7.1 职责与架构分工（方案 §2.2、§9.3）

桌面壳负责**原生窗口、原生菜单、原生对话框、文件写盘与安全边界**，**不承载仿真逻辑**。仿真引擎（`Kernel`）直接运行在 Electron 的**渲染进程**内（04 UI 直接 `new Kernel`），这样 60fps 的矩阵和曲线刷新不需要把几千个页片状态通过 IPC 在主进程和渲染进程之间来回序列化。

| 文件 | 运行环境 | 职责 |
| --- | --- | --- |
| `electron/main.cjs` | 主进程（Node.js 能力完整） | 创建 `BrowserWindow`、构建中文原生菜单、处理原生“另存为”对话框并写 UTF-8 文件、弹原生消息框、管理应用生命周期与窗口安全策略 |
| `electron/preload.cjs` | 预加载脚本（隔离上下文） | 在页面与 Electron 之间架桥：只向网页暴露 `window.simosNative` 的 4 个白名单方法，绝不暴露 `require`、`process` 或 `ipcRenderer` 本体 |

`BrowserWindow` 的安全配置（`main.cjs` 写死）：

- `contextIsolation: true`（页面 JS 与 preload 的 JS 上下文隔离）、`nodeIntegration: false`（页面代码不能直接 `require('fs')`）。
- `webSecurity` 保持 Electron 默认开启；`setWindowOpenHandler(() => ({ action: 'deny' }))` 禁止页面内 `window.open` 弹新窗口；监听 `will-navigate` 拦截跨源或非法 URL 跳转（页面不能自己跳到外部网站）。

### 7.2 窗口与加载逻辑（`main.cjs`）

- **尺寸与标题**：默认 `1520×960`，最小允许缩小到 `1280×800`；标题固定为 `SimOS — 可视化操作系统仿真平台`（对齐方案 §2.1）；图标使用 `assets/icon.png`；窗口底色 `#0B1020` 减少首屏白闪；保留原生菜单栏（`autoHideMenuBar: false`）。
- **防白屏/防永不显示**：初始 `show: false`，等 `ready-to-show` 事件再 `win.show()`；同时设置 **4 秒兜底定时器**（调用 `.unref()` 避免定时器拖住进程退出），万一 `ready-to-show` 未触发也会在 4 秒后强制显示窗口；窗口关闭时清理定时器并释放 `mainWindow` 引用。
- **两种加载模式**：
  - 开发模式：环境变量 `SIMOS_DEV_SERVER_URL` 或 `VITE_DEV_SERVER_URL` 存在时，`win.loadURL(devUrl)` 加载 Vite 开发服务器页面（由 `dev-electron.mjs` 自动设置）；
  - 生产/打包模式：默认 `win.loadFile(path.resolve(__dirname, '../dist/index.html'))` 加载本地构建产物。
- **开发者工具**：只有显式设置环境变量 `SIMOS_OPEN_DEVTOOLS=1` 才自动以分离窗口（detach）打开 DevTools。
- **生命周期**：`app.whenReady()` 后依次注册 IPC、设置中文应用菜单、创建窗口；macOS 点 Dock 图标（`activate`）若无窗口则重建；`window-all-closed` 在非 macOS 平台（Windows/Linux）直接 `app.quit()`。启动阶段异常打印错误日志并 `app.quit()`，不残留半初始化进程。

### 7.3 原生菜单与标准动作契约

`main.cjs` 构建四组中文菜单。菜单本身**不直接改内核状态**，而是通过 `webContents.send('menu-action', action)` 把**标准动作字符串**单向发给渲染进程，由 04 UI 订阅后执行与界面按钮完全一致的控制函数（避免“菜单一套逻辑、按钮另一套逻辑”）。方案 §9.3 规定的 6 个标准动作名严格一致：

| 菜单路径 | 菜单文案 | 快捷键 | 发送的 `action`（或直接处理） | 说明 |
| --- | --- | --- | --- | --- |
| 文件 | 导出实验汇总 CSV | `Ctrl+S`（mac `Cmd+S`） | `export-csv` | 转给 04 UI 汇总导出 CSV，UI 再调 `saveTextFile` 弹另存框 |
| 文件 | 导出当前仿真配置 | `Ctrl+Shift+S` | `export-config` | 转给 04 UI 导出当前配置文本 |
| 文件 | 退出 | 系统默认 | `role: 'quit'` | Electron 原生退出角色 |
| 视图 | 全屏切换 | `F11` | `role: 'togglefullscreen'` | 原生全屏 |
| 视图 | 放大 / 缩小 / 恢复缩放 | `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | 主进程直接 `setZoomFactor` | 放大上限 2.0、缩小下限 0.5、步长 0.1（用 `toFixed(2)` 消浮点尾差），恢复为 1.0 |
| 视图 | 刷新视图 | `Ctrl+R` | `refresh-view` | 发送**局部刷新动作**而非 `location.reload()` 整页重载，保留用户输入内容与键盘焦点 |
| 仿真 | 运行 / 暂停 | `F5` | `toggle-run` | 转给 UI 切换仿真运行状态 |
| 仿真 | 单步 10 tick | `F10` | `step-10` | 转给 UI 单步推进 10 tick |
| 仿真 | 复位当前场景 | `F12` | `reset-sim` | 转给 UI 复位当前场景 |
| 帮助 | 跨机一致性自检 | 无 | `self-fingerprint` | 转给 UI 调 `computeSelfcheckLines` 跑 §6.4 自检 |
| 帮助 | 关于 SimOS | 无 | 主进程直接弹窗 | 原生模态框显示版本 v1.0.0、Electron/Chromium 版本与特性简介 |

> 目标窗口选择逻辑 `getTargetWindow()`：优先主窗口 `mainWindow`（未销毁），其次当前聚焦窗口，再其次现存第一个窗口；发送前再次检查 `!win.isDestroyed()`，防止窗口刚关闭时向已销毁对象发消息抛异常。

### 7.4 受限 IPC 与 preload 安全桥

主进程只注册了两个 `ipcMain.handle` 通道（除此之外没有任何通用 IPC 通道）：

#### （1）`simos:save-text-file`（另存文本文件）

- **入参校验**：`payload` 必须是对象且 `payload.content` 必须是字符串，否则抛 `TypeError('save-text-file 参数无效')`，不让非法数据进入写盘流程。
- **防路径穿越**：`defaultName` 先 trim，经 `path.basename` 剥掉所有目录前缀（用户或上游即使传了 `../../evil.bat` 或绝对路径也只剩文件名部分），空白回退为 `simos-export.csv`。
- **扩展名白名单**：`normalizeExtensions` 只放行匹配 `/^[a-z0-9]{1,10}$/` 的小写字母数字扩展名（自动去掉前导点、转小写），最多取前 **8 个**；`filters` 支持数组（显示名截断到 80 字符，空则回退 `'SimOS 文件'`），也兼容旧版扁平字段 `filterName` + `extensions`（默认回退 `['csv']`）。
- **弹框与写盘**：优先以消息发送者所在 `BrowserWindow` 为父窗口调模态 `dialog.showSaveDialog`（找不到才弹独立对话框）。用户点取消返回 `{ canceled: true, ok: false }`；确认后以 **UTF-8** 编码 `fs.writeFileSync` 写入用户选定的路径，返回 `{ canceled: false, ok: true, filePath }`（注意这里不主动加 BOM，CSV 是否需要 BOM 由 04 组拼 `content` 时决定）。

#### （2）`simos:show-message`（原生消息框）

- `payload` 非对象容错为空对象；`type` **只放行 `'warning'`**，其余一律收敛为 `'info'`（防止注入 Electron 不支持的 dialog 类型导致异常）；`title`/`message`/`detail` 非字符串分别回退 `'SimOS'` / `''` / `undefined`；按钮固定 `['确定']`。
- 以发起者窗口为模态父窗口弹 `dialog.showMessageBox`，返回 `{ response }`（用户点击按钮的索引）。

#### preload 暴露的 `window.simosNative`（共 4 个方法）

`preload.cjs` 通过 `contextBridge.exposeInMainWorld('simosNative', ...)` 暴露以下对象（04 的 `src/ui/native_api.ts` 已封装调用它）：

| 方法 | 返回形式 | 说明 |
| --- | --- | --- |
| `saveTextFile(payload)` | `Promise<{canceled, ok, filePath?}>` | 调 `ipcRenderer.invoke('simos:save-text-file', payload)`；入参/返回值都是可结构化克隆的普通数据 |
| `showMessage(payload)` | `Promise<{response: number}>` | 调 `ipcRenderer.invoke('simos:show-message', payload)` |
| `getPlatformInfo()` | 同步对象 | 只读返回 `{ platform, arch, versions: { electron, chrome, node } }` 这几个字符串字段，**不暴露完整 `process` 对象** |
| `onMenuAction(callback)` | 取消订阅函数 `() => void` | 校验 `callback` 必须是函数否则抛 `TypeError`；内部包装监听器，**过滤掉原始 `_event` 对象**（防止网页拿到 `event.sender` 等底层能力），只把 `String(action)` 传给回调；返回 `() => ipcRenderer.removeListener('menu-action', listener)` 供页面卸载或视图销毁时精确解绑，防监听泄漏 |

---

## 8. 产物⑥：门禁、边界扫描与根工程脚本/配置

### 8.1 一键质量门禁 `scripts/verify.mjs`（`npm run verify`）

- **含义与使用**：一条命令按固定顺序串行执行四步，任一步非 0 退出立即中止并返回非 0 退出码（CI 与提交前自检的统一标准）。所有路径都锚定脚本自身位置（`import.meta.url` 解析），不依赖你从哪个目录调用它。
- **四步内容**：
  1. **边界与公平性 AST 检查**：`node scripts/check_boundaries.mjs`；
  2. **全量 TypeScript 类型检查**：`node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`；
  3. **Vitest 全量测试**：运行 `vitest.mjs run --root <rootDir>` 加四个工作包的 `tests` 目录（自动识别四包拆分布局与合并单树 `tests/` 布局）；
  4. **Vite 生产构建**：`node node_modules/vite/bin/vite.js build --config vite.config.ts`。
- 注意：`verify.mjs` 直接通过 `process.execPath`（当前 Node 可执行文件）拉起子步骤，避免 Windows 下 `.cmd` shim 包装差异。若在你本机终端遇到 Vitest worker 异常，先看 §12 FAQ（与 `NODE_OPTIONS`/`ELECTRON_RUN_AS_NODE` 环境变量有关）。

### 8.2 边界与公平性 AST 扫描 `scripts/check_boundaries.mjs`（`npm run check:boundary`）

这是保障方案 §7.3（防偷看未来与公平隔离）、§8.4（确定性）与 §9.5（边界规则）落地的核心工具。

- **为什么用 AST 而不是正则 grep**：纯正则既容易误伤（例如注释里写一句“禁止 Math.random”就被判违规、字符串里写 `"@ts-ignore"` 被误报），又容易漏抓（例如写 `window['Math']['random']()`、正则字面量后藏代码、或用 `import('./x')` 动态绕过）。本脚本用 `ts.createSourceFile(..., setParentNodes=true)` 构建真实语法树，按 AST 节点类型判断。
- **扫描范围与自适应布局**：
  - 扫描每个包根下的 `src/core`、`src/ui`、`src/world` 下全部 `.ts`/`.tsx` 文件（`src/world` 也扫，因为场景模板同样严禁随机和时钟）；
  - 无参调用时自动识别 01–04 四个镜像目录（四包拆分布局，当前扫描共 **50 个源文件**）；若当前根下没有这四个目录但存在 `src/core`（临时合并单树、Docker `/work`），自动回退扫描该单树；
  - **拒绝零文件空转假通过**：若扫描不到任何工作包或源文件数为 0，直接报错退出，杜绝脚本在错误目录里“空跑成功”。
- **四条核心禁令（均基于 AST 节点检查）**：

| 规则 | 检查细节 | 设计原因 |
| --- | --- | --- |
| 禁止显式 `any` 与压制类型检查注释 | 查 `AnyKeyword` 节点；遍历 `ts.getLeadingCommentRanges`/`getTrailingCommentRanges` 并按 `pos` 去重收集**真实注释区间**（含文件末尾游离注释），在注释里找 `@ts-ignore` / `@ts-expect-error` | 字符串 `"@ts-ignore"` 不误伤，正则字面量不干扰，真实压制注释必被抓 |
| 禁止非确定随机源与墙钟 | 查 `Math.random`、`Date.now`、`performance.now` 的标识符/属性访问节点（及元素访问形式） | 保证跨机同种子复现（世界与 UI 层也不能偷偷用时钟驱动随机） |
| 策略层 `src/core/policy` 严格 import 白名单 | 只放行同目录 `./xxx`（归一化反斜杠，拒绝 `./../kernel` 或 `./a/../..` 借 `./` 前缀跳出策略目录）与 `../types`、`../prng`（同时兼容四包直连指向 `01/src/core/types`、`prng` 的规范路径），以及检查静态 `import`/`export ... from`、动态 `import()`、`require()` | 策略只能依赖纯类型/随机源和自身模块，不能反向 import 内核主循环、调度器或世界层去偷看状态 |
| 策略层禁止未来真值字段 & Oracle 隔离 | 7 个禁用标识符：`willFreeAt`、`futureFreeTick`、`expectedLife`、`plannedDuration`、`lifetimeHint`、`workloadHintForScenario`、`plannedHoldTicks`（同时查点访问属性名与字符串下标 `obj['willFreeAt']`）；非 `tools/` 目录禁止以任何方式（import/require/字符串路径）引用 `oracle_policy` | 策略只能看到“已发生事件”，绝不能读取计划好的未来释放时刻或负载提示；G5 先知参考策略只准活在 `tools/` 外层通过闭包注入 |

- **库式导出与 CLI 双模式**：导出纯函数 `checkBoundaries(rootDir): string[]`（返回错误列表，不调用 `process.exit`），因此 01 的 `boundary.test.mjs` 可以在 Vitest 进程内直接调用它做正反盲测；作为 CLI 直接运行时，有错打印到 stderr 并 `process.exit(1)`，无错打印通过信息并返回退出码 0。

### 8.3 其余 7 个根脚本逐一说明（`scripts/` 下归 01 的文件共 9 个）

| 脚本文件 | 怎么运行 / 对应 npm 命令 | 是什么与怎么实现的 |
| --- | --- | --- |
| `scripts/selfcheck.ts` | `npm run selfcheck`（即 `tsx scripts/selfcheck.ts`） | §6.4 跨机自检 CLI 薄包装：import 01 `src/world/selfcheck.ts` 的 `computeSelfcheckLines()`（合并单树时 import 路径由 `merge_mirror.mjs` 自动改写），stdout 只打印 3 行指纹；异常写 stderr 并置退出码 1 |
| `scripts/dev-electron.mjs` | `npm start` 或 `npm run electron:dev` | 跨平台桌面开发一键启动器：① 用 `process.execPath` 直接运行根 `node_modules/vite/bin/vite.js`，参数 `--config vite.config.ts --host 127.0.0.1 --port 5173 --strictPort`（固定端口，被占宁可报错也不静默换端口导致 Electron 连错地址）；② 每 250ms 轮询 HTTP 请求 `http://127.0.0.1:5173`（单次 2s `AbortSignal.timeout` 防挂起，总上限 30s）确认返回 200；③ 给 Electron 子进程环境变量写入 `SIMOS_DEV_SERVER_URL` 并**删除 `ELECTRON_RUN_AS_NODE`**（防止从 VS Code/WorkBuddy 等 Electron 宿主终端继承该变量导致 Electron 退化成纯 Node 进程不开窗口），启动真实 Electron 二进制加载 `electron/main.cjs`；使用独立临时 `userData` 目录（`os.tmpdir()/simos-dev-userdata`）避免与已安装实例抢单实例锁；任一子进程退出即清理另一个并透传退出码（关闭窗口自动关掉 Vite） |
| `scripts/dev_electron.py` | `python scripts/dev_electron.py`（无 Node 脚本环境偏好时备选） | `dev-electron.mjs` 的 Python 等价薄包装：用 Python `subprocess` 拉起同一套 Vite + Electron 流程，方便习惯 Python 启动的同学 |
| `scripts/merge_mirror.mjs` | `node scripts/merge_mirror.mjs --repo-root <仓库根> --out <输出目录> [--version 1.0.0]`；也可作为库被 import `mergeMirrorTree` / `computeSourceDigest` | **四包镜像 → 标准单树合并器**（方案 §9.2）。在临时输出目录复制根壳层（`electron/`、`scripts/`、`assets/`、配置等）并并入 01–04 的 `src/`、`tests/`、`tools/`、`experiments/`、`scripts/` 模块子目录；用 TypeScript AST/路径映射把 `../01_...`、`../../03_...` 等跨包 import 归一成单树相对路径（同时改写 `scripts/selfcheck.ts` 的 import 路径）；生成单树 `index.html`（`<script src="/src/ui/main.ts">`）、单树 `vite.config.ts`（`@ui` → `src/ui`）、单树 `tsconfig.json` 与版本 `1.0.0` 的合并 `package.json`；导出 `computeSourceDigest` 对构建输入源码算 SHA-256 供打包溯源。**绝不修改源目录文件** |
| `scripts/pack_desktop.mjs` | `npm run pack:win` / `pack:mac` / `pack:portable`（也可 `--zip` 或 `--zip-only`） | 统一桌面打包编排器，详见 §9.1–§9.3（临时合并、junction 链接防误删、门禁后 electron-builder、构建信息溯源、纯 Node 生成带 UTF-8 标志与 CRC32 的交付 zip） |
| `scripts/generate_icons.mjs` | `node scripts/generate_icons.mjs`（图标已生成并提交在 `assets/`） | 纯 Node（仅用内置 `zlib` 等，无第三方图像库）**确定性**生成 SimOS 应用图标：手写 PNG 编码器画圆角底+内存池/寿命区几何图形，输出 512×512 `assets/icon.png` 与内含 16/24/32/48/64/128/256 七种分辨率条目的 ICO 文件 `assets/icon.ico`（符合 Windows ICO 目录格式与 BMP/PNG 嵌入规范）。同代码每次跑输出字节完全一致 |
| `scripts/make_installer_bundle.mjs` | `npm run bundle:installer`（需先跑 `npm run pack:win` 生成 `release/SimOS-Setup-1.0.0.exe`） | 把官方 NSIS 安装向导切分成仓库内可分发的 40 MiB 分片并生成一键安装脚本，详见 §9.3 |

> **根 `scripts/` 里没有归 01 的 `run_experiments.ts`**：方案 §9.2 单树中的 `scripts/run_experiments.ts` 是 04 跑批 CLI 的薄包装，在四包目录下位于 `04_成员_设备世界与可视化/scripts/run_experiments.ts`，由根 `package.json` 的 `npm run exp` 调用 `04/tools/run_experiments.ts`。01 只提供它底层调用的单局入口 `batch_entry.ts`。

### 8.4 根工程配置文件（01 收口维护）

| 文件 | 关键配置内容与原因 |
| --- | --- |
| `package.json` | `"main": "electron/main.cjs"`（Electron 启动主进程入口）；`"type": "module"`（根 JS/TS 配置走 ESM，故 `electron/*.cjs` 与 `afterPack.cjs` 用 `.cjs` 显式 CommonJS）；`"engines": { "node": ">=24.0.0" }`；依赖精确锁组合：TypeScript `~5.9.3`（保留 `ts.createSourceFile` 经典 AST 接口，**严禁升 TypeScript 7.x**，其入口变更会破坏 AST 门禁）、Vite `^8.4.6`、Vitest `^5.1.2`（与 Vite 8 配对）、Electron `^45.8.2`、electron-builder `^26.18.1`、`tsx` `^4.23.16`、`@types/node` `^24.19.5` |
| `package-lock.json` | 锁定完整依赖树，全员与 CI/Docker 统一用 **`npm ci`** 安装（不要随手 `npm install` 漂版本） |
| `tsconfig.json` | `target: ES2022`、`module: ESNext`、`moduleResolution: Bundler`、`strict: true`、`noUncheckedIndexedAccess: true`、`types: ["node", "vitest/globals"]`；`include` 显式列出根 `scripts/**/*.ts` 与四包 `src`/`tests`/`tools`（及 04 `scripts`），排除 `node_modules`/`dist`/`release`；四包原地直连就能做跨包全量类型检查 |
| `vite.config.ts` | `base: './'`（关键：打包成 `.exe` 后页面通过 `file://` 协议加载 `dist/index.html`，资源引用必须用相对路径 `./`，用 `/` 绝对路径会找不到 JS/CSS）；`server.fs.allow` 允许仓库根跨包引用；别名 `@core` → `01/src/core`、`@ui` → `04/src/ui`、`@world` → `01/src/world`；`build.outDir` 指向根 `dist` 并 `emptyOutDir: true` |
| `index.html` | 根工程 HTML 壳：`<div id="app"></div>`，标题 `SimOS — 可视化操作系统仿真平台`，通过 `<script type="module" src="/04_成员_设备世界与可视化/src/ui/main.ts">` 直接引用 04 前端入口；合并单树时由 `merge_mirror.mjs` 归一为 `/src/ui/main.ts` |
| `electron-builder.yml` | `appId: com.oslab.simos`、`productName: SimOS`、`asar: true`、`afterPack: afterPack.cjs`、输出目录 `release`；`files` 只打 `dist/**/*`、`electron/**/*`、`assets/**/*`、`package.json`（纯运行时文件，不带源码测试与 node_modules 开发依赖）；Windows `portable` + `nsis`（x64），`nsis.oneClick: false`（**非一键静默安装，是带目录选择和确认页的官方安装向导**）、`allowToChangeInstallationDirectory: true`，产物名模板 `${productName}-Portable-${version}.${ext}` 和 `${productName}-Setup-${version}.${ext}`；mac `identity: null`（关官方证书自动签名），`dmg` + `zip`（arm64 + x64），产物名 `${productName}-${version}-${arch}.${ext}` |
| `afterPack.cjs` | macOS 专属打包后钩子（CommonJS），详见 §9.4 |
| `.gitignore` / `.dockerignore` | `.gitignore` 忽略 `node_modules/`、`dist/`、`release/` 等生成物；`.dockerignore` 额外排除 `node_modules`、`dist`、`release`、`*.exe`、`*.dmg` 等宿主机产物，防止 Windows 二进制混进 `node:24-alpine` 容器或拖慢 Docker 构建上下文 |

---

## 9. 产物⑦：桌面打包、安装包分发、Docker 与云端 CI

### 9.1 桌面打包产物有哪些、怎么用（`release/`）

执行 `npm run pack:win` 后，在仓库根 `release/`（已 gitignore，不入库）生成：

| 文件 | 是什么（含义） | 适合谁 / 怎么用 |
| --- | --- | --- |
| `SimOS-Portable-1.0.0.exe`（约 105.7 MB） | Electron 官方 **portable 便携单文件包**：把 Chromium、Node 运行时、应用代码自解压打包成一个 `.exe` | 不想安装、只想拷到 U 盘或桌面双击就跑的用户；双击后自解压启动窗口，无需管理员权限、无需电脑装 Node 或联网 |
| `SimOS-Setup-1.0.0.exe`（约 116.3 MB） | **官方 NSIS 安装向导程序**（`oneClick: false`） | 希望像正规 Windows 软件一样“下一步”安装的用户：可选择安装目录、创建桌面快捷方式、写入开始菜单与注册表卸载项，支持在“设置→应用”里正常卸载 |
| `build-info.json` | 构建溯源清单 | 记录版本号（`1.0.0`）、git commit 哈希、构建时间、打包模式与应用构建输入源码的内容 SHA-256 摘要（`computeSourceDigest`），用于证明某次交付包对应哪份代码 |

**关于代码签名与 SmartScreen**：项目未购买商业代码签名证书（Windows 未签名 `.exe` 从浏览器下载后运行，Windows SmartScreen 可能弹蓝色提示“Windows 已保护你的电脑”——点 **“更多信息” → “仍要运行”** 即可；用 U 盘直接拷贝的文件通常没有“网络来源”标记，不会触发）。这一点与方案 §10.5 一致，需如实告知验收同学。

### 9.2 `scripts/pack_desktop.mjs` 是怎么实现安全打包的

1. **临时英文短路径合并**：在系统临时目录（如 `%TEMP%/simos-pack-XXXXXX`）创建纯英文路径的构建工作区，调用 `merge_mirror.mjs` 合并四包，避免仓库中文路径（`E:\资料\OS课设`）在原生工具链中引发兼容问题，也避免旧构建残留文件句柄被 electron-builder 扫进包内。
2. **保护仓库 `node_modules` 的 junction 技巧**：把仓库根真实的 `node_modules` 通过目录联接（junction）挂到临时构建根（临时 `app` 目录）的**上一级**目录中，供 `tsc` / `vite` 向上查找模块解析，但**不位于被打包的 `app` 目录内**，因此不会被打进 `app.asar`（包体干净）。清理临时目录前**先显式解除 junction 链接**再递归删除，绝不误删仓库真实的依赖文件。
3. **打包前强制过门禁**：在临时合并单树内依次跑 ① 边界 AST 检查（验证跨包 import 归一后仍然零违规且非零扫描）→ ② `tsc --noEmit` → ③ `vite build` → ④ `electron-builder`（`publish: 'never'` 不自动上传）。
4. **Electron 45 离线二进制预热**：Electron 45 的 npm 包取消了 postinstall 自动下载二进制，`npm ci` 后 `node_modules/electron/dist` 可能为空。`pack_desktop.mjs` 在 Windows 打包时会先触发 `require('electron')`（或检查本地 dist）预热二进制，优先使用本地 `node_modules/electron/dist` 作为 `electronDist` 传给 electron-builder，使本机具备缓存后可离线打包；macOS arm64/x64 多架构则由 electron-builder 按目标架构分别解析对应 Electron 二进制，避免拿单一 x64 缓存去塞 arm64 包。
5. **临时 `electron-builder.yml` 隔离**：把 yml 配置复制改写进临时单树（包括临时 `extraMetadata`），调用 `builder.build({ projectDir: appDir, publish: 'never' })` 时不额外传与 yml 冲突的 options.config 数组合并，避免重复打出多余目标。
6. **交付总 zip（方案 §10.1）**：支持纯 Node 实现的 ZIP 打包器（无需本机装 WinRAR/7zip，写入标准本地文件头与中央目录、CRC32 校验与 UTF-8 文件名标志）：
   - `node scripts/pack_desktop.mjs --win --zip`：打完 Windows 双包后顺带生成 `release/SimOS-v1.0.0-桌面软件交付包.zip`；
   - `node scripts/pack_desktop.mjs --zip-only`：若 `release/` 下已收集好 Windows/macOS 产物，直接合成总交付 zip（含双平台产物与 `build-info.json`）。
7. **软件分发只认 `release/` 的 `.exe`**：工程**不设独立的 `SimOS运行版` 目录或常驻 `.bat` 启动器**（早期旧目录已清理）。开发用 `npm start`，分发用 `.exe`。

### 9.3 仓库内一键安装分发：`安装程序/`（组员零依赖安装）

- **为什么要把安装包放进 git 仓库还要切片**：组长要求仓库里直接带**官方 NSIS 安装向导**让组员 `git pull` 后直接安装；但 `SimOS-Setup-1.0.0.exe` 约 116.3 MiB，超过 GitHub 普通 git **单文件 100 MiB** 硬限制（而且直接推 `.exe` 二进制受 `.gitignore` 规则限制，GitHub Releases 又需要额外平台上传）。切片成 40 MiB 的 `.partN` 数据文件既不触发 `.exe` 忽略规则，又远低于 100 MiB 上限，且**不需要组员装 Git LFS**。
- **`安装程序/` 目录里有什么**：
  - `SimOS-Setup-1.0.0.exe.part1`、`part2`、`part3`（每片 40 MiB，最后一片为剩余部分，总计还原为完整的官方 NSIS 安装向导）；
  - `安装SimOS.bat`（一键安装启动脚本）；
  - `manifest.json`（记录原始安装包文件名、大小、SHA-256 哈希与分片列表）；
  - `安装说明.txt`（给组员看的简短图文步骤说明）。
- **组员怎么使用**：
  1. `git pull`（或 `git clone`）仓库最新代码；
  2. 打开 `安装程序/` 文件夹，双击 **`安装SimOS.bat`**（如杀毒软件弹提示选择允许）。
- **`安装SimOS.bat` 的实现原理**（纯 ASCII 文本 + CRLF 行尾编写，避免中文 Windows cmd 编码把中文文件名解析乱）：
  - 用 `%~dp0` 获取 bat 自身所在目录（天然兼容中文路径，不依赖调用者 cwd），用 `%TEMP%` 下固定目标路径拼接输出文件；
  - 用 Windows 原生命令 `copy /b "<part1>"+"<part2>"+"<part3>" "<%TEMP% 输出路径>"` **二进制模式无损拼接**三个分片；
  - 用系统自带 `certutil -hashfile "<输出文件>" SHA256` 计算合并后哈希，与内嵌在 bat 里的预期 SHA-256 字符串比对；**不一致立即报错退出**（防止组员只 pull 了一半分片或传输损坏还继续安装）；
  - 校验通过后启动安装文件（弹出 NSIS 图形安装向导），组员自己点“下一步”、选安装目录即可，全程**不需要电脑安装 Node.js**。
- **代码更新后如何重刷 `安装程序/`**（仅 01 执行）：
  ```powershell
  npm run pack:win            # 基于最新代码重打 release/SimOS-Setup-1.0.0.exe（先确认源码已合并最新）
  npm run bundle:installer    # 重新切分 3 个分片、重算 SHA-256 并刷新 bat 与 manifest.json
  git add 安装程序/ && git commit -m "chore(release): 刷新 NSIS 安装程序分片" && git push
  ```
  `make_installer_bundle.mjs` 会自动清理旧 `.part` 文件再写入新分片，不会留下多余分片导致 `copy /b` 拼错。

### 9.4 macOS 打包与 `afterPack.cjs` ad-hoc 签名时序

- **问题背景**：macOS 对未签名 `.app` 默认拦截；若不签名或签名顺序错，打成 `.dmg` / `.zip` 后再签名就来不及了。方案 §10.3 要求 `mac.identity: null`（不用不存在的 Apple 开发者证书，避免 electron-builder 因找证书失败报错）并改用本地 **ad-hoc（`-` 身份）签名**。
- **`afterPack.cjs` 实现**：electron-builder 的 `afterPack` 钩子在**每个架构的 `.app` 包组装完成后、压缩成 `.dmg` 和 `.zip` 之前**执行。
  - 非 mac 平台或非 darwin 构建直接跳过；
  - 读取 `context.appOutDir` 目录（electron-builder 会按目标架构传入 `mac/`（x64）或 `mac-arm64/`（arm64）目录），自动筛选其中以 `.app` 结尾的真实应用包路径，找不到直接抛错（杜绝“签了个空目录自以为成功”）；
  - 对每个 `.app` 执行 `codesign --force --deep --sign - <appPath>`，失败打印 stderr 并 reject。
- **如实声明**：本地 ad-hoc 签名**不等于** Apple 官方开发者签名与公证。mac 用户首次打开需参考包内附带的 `packaging/macOS首次打开说明.txt`（右键“打开”或终端执行 `xattr -cr <路径>`）。mac 包必须在 macOS 主机或 CI `macos-latest` runner 上执行 `npm run pack:mac`（脚本在非 darwin 平台跑 `--mac` 会直接提示去 mac 打包）。

### 9.5 Docker 辅助环境（方案 §10.4，加分项）

根目录提供两个 Dockerfile 与编排文件，均基于 **`node:24-alpine`** 构建阶段，先 `npm ci` 再 `COPY` 源码并调用 `merge_mirror.mjs` 合并成单树（容器内工作目录 `/work` 或 `/app`），国内网络加速通过显式环境变量 `NPM_CONFIG_REGISTRY` 传入（默认官方源，仓库里不写死 `.npmrc`）：

| 服务 / 文件 | 构建过程 | 运行方式与输出 |
| --- | --- | --- |
| `experiments`（`Dockerfile.experiments`） | 合并到 `/work` 后，**在镜像构建期真实执行** `node scripts/check_boundaries.mjs` 与 `npx tsc -p tsconfig.json --noEmit`（边界或类型有错直接构建失败） | 默认执行 `docker compose run --rm experiments` 跑 3 种子快速冒烟（内部调用 04 的 `tools/run_experiments.ts --seeds 3`）；`./results` 挂载到容器 `/work/results` 回传宿主机。也可在命令尾部追加参数覆盖默认 CMD（如换种子数或 `--out-dir`） |
| `web`（`Dockerfile.web`） | 多阶段构建：第一阶段在 node:24-alpine 合并单树到 `/app` 并 `vite build`；第二阶段用 **`nginx:alpine`** 把 `/app/dist` 拷到 `/usr/share/nginx/html` | 执行 `docker compose up -d web` 后访问 `http://localhost:8080` 做浏览器辅助预览（映射 `8080:80`）。**定位声明**：浏览器预览只是加分辅助演示，Electron 桌面软件才是主交付物（浏览器内无 `window.simosNative` 原生能力，导出文件走浏览器下载兜底） |

### 9.6 GitHub Actions 云端双平台构建与发布（`.github/workflows/release.yml`）

- **触发方式**：推送形如 `v*` 的 tag（如 `git tag v1.0.0 && git push origin v1.0.0`）自动触发；也支持 GitHub 网页 Actions 面板手动 `workflow_dispatch` 触发验证。
- **构建矩阵**：`windows-latest` 与 `macos-latest` 两个 runner（`fail-fast: false`，一边失败不影响另一边出包；同一 ref 新触发会取消旧运行 `cancel-in-progress: true`）。统一 `actions/checkout@v4` + `actions/setup-node@v4`（Node `'24'`，开启 npm 缓存）+ `npm ci --no-audit --no-fund`。
- **流水线步骤**：
  1. 先跑 `npm run verify` 门禁（门禁不过绝不出包）；
  2. Windows runner 跑 `npm run pack:win`；mac runner 跑 `npm run pack:mac`（显式设 `CSC_IDENTITY_AUTO_DISCOVERY: 'false'`，与 `identity: null` 双保险关闭证书查找）；
  3. 用 `actions/upload-artifact@v4` 上传两个平台的构建产物；
  4. **仅当推送的是 `v*` tag 时**，追加在 `ubuntu-latest` 运行的发布任务：下载两个平台产物，汇总生成 `SimOS-v1.0.0-桌面软件交付包.zip` 与 `build-info.json`，通过 `gh release create` 把各平台包和总交付 zip 自动发布到 GitHub Releases。

---

## 10. 产物⑧：01 的测试集与文档

### 10.1 01 的 6 个测试文件（`01_组长_架构与内核/tests/integration/`，共 45 个用例）

这些测试文件全部位于 01 目录下，按《技术选型与四人分工.md》“测试在哪组目录就由哪组维护”归 01 编写和维护。它们测的是**契约、边界、确定性、打包和跨模块接线**，不替代 02/03/04 自己目录里的专项测试：

| 测试文件 | 重点测试内容 | 用到的测试手法 |
| --- | --- | --- |
| `contract.test.ts` | `types.ts` 的所有顶层接口/类型别名声明与设计方案正文中 7 个契约代码块逐字段一致 | TS AST `createPrinter` 去注释规范化后比对 |
| `determinism.test.ts` | `mulberry32`/`mixLogicalSeed` 确定性；`runBatch` 新旧重载等价与 `invariantErrors` 为空；不同种子产生不同指纹；连续 `step(1)` vs 一次 `step(n)` vs 不规则分块 vs 5x 步长 vs 双实例交替步进指纹全一致；`runExperimentJob` 多实例可复现 | 同入参重复运行比对 `fingerprint` / `metrics` |
| `boundary.test.mjs` | 真实 01–04 源码扫描返回 `[]`；脚本从仓库根、01 目录、无关临时目录运行都返回退出码 0（不依赖 `cwd`）；构造各类违规临时样本必须被抓：显式 `any`、`@ts-ignore`（且字符串不误伤）、`Math.random`/`Date.now`、策略越白名单 import（含 `./../` 逃逸与反斜杠）、策略点访问与字符串下标读 7 个未来字段、非 `tools` 引用 `oracle_policy`；合并单树无参 CLI 真实扫描非空且空目录拒绝假通过 | 在系统临时目录动态生成违规 `.ts` 样本跑 `checkBoundaries` 与 CLI 子进程断言 |
| `packaging.test.mjs` | 四包合并成临时单树后镜像文件齐全、跨包 import/HTML/Vite/TS 配置归一正确，且在合并单树上跑边界扫描非零文件并通过；验证合并产物结构与方案 §9.2 对齐 | 调用 `mergeMirrorTree` 合并到临时目录后跑门禁 |
| `integration.test.ts` | 跨模块集成：锁与信号量直接移交、队列句柄移交恢复、页缓存跨层链路与全场景矩阵（§12.1 归 02 的 `test_blocking_syscall_resume_once` 与 `test_pcb_state_derivation_and_orphan_lock` 经 02 提议已由 01 移入 02 的 `a_scheduler.test.ts`，前者函数体内已合并覆盖 IO_READ/LOCK/SEM_WAIT/POP_Q/防抢空 ①–④ 全项） | `new Kernel` 真实推进数千至数万 tick 后断言状态与指标 |
| `experiment_and_wiring.test.ts` | 实验矩阵展开与 worker 并行/串行结果一致；`runExperimentCli` 小规模真实运行写出文件（输出到系统临时目录，不污染 04 正式结果目录）；`computeSelfcheckLines` 两次调用与独立 `tsx` CLI 跨进程输出 3 行一致；方案 §12.1 D 组契约接线与机制真实性测试（`bridgeCallKey` 三元组、syscall 后清零、`siteCallCounts` 一致、Monitor 单总线防双喂、S2 G1 页寿命混放、S4/S6 固定到达率首次尝试严格等于计划 `emitTick`、S6 A1 不翻转等） | 真实 `Kernel` 20000 tick 全量跑到终点断言、跨进程 `tsx` 自检比对 |

> 测试文件名 `determinism.test.ts` 等不含 A/B/C/D；但**测试用例名称里**保留的 `test_pool_invariants_zero_reservation` 等 snake_case 名称是为了精确对齐方案 §12.1 点名清单的自动化统计（50/50 同名覆盖），属正常命名约定。

**运行方式**：

```powershell
# 只跑 01 自己的测试（6 文件 45 用例）
npx vitest run --root . 01_组长_架构与内核/tests

# 跑全仓四个工作包全部测试（当前 16 文件 136 用例）
npm test
```

### 10.2 `docs/` 与本 README 的分工

- `docs/说明书初稿-01-总体架构契约与桌面打包.md`：按方案 §11.1 文档分工提前撰写的**说明书正文素材初稿**（适合直接改写进课程设计说明书的“总体架构”“契约”“门禁”“桌面打包”章节）。其中早期写下的文件扫描数（48）与测试文件数（12 文件 126 用例）是当时的快照，**最新数字以本 README §1.3 和实测输出为准**。最终说明书的 H1–H4 实验数值须在全量跑批完成后按真实报告填入，01 不预填未跑全量的数字。
- `docs/跨组整改工单-2026-12-28.md`：开发中期 01 做代码审查时给其他组开出的整改工单（含方案条款依据、复现实测证据、建议改法与验收标准）。所有条目均已闭环或经组长拍板处理（例如页置换实验室 UI 入口经确认因关联不大有意取消，属设计取舍而非漏交付），保留作过程证据存档。
- `01_组长_架构与内核/README.md`（本文）：面向日常使用、答辩讲解与接手的**产物使用与实现手册**，随 01 代码同步更新。
- 根 `README.md`：面向全仓库访客/组员的入口导航与一键安装说明（01 维护）。

---

## 11. 常用命令速查（PowerShell 直接复制）

以下命令默认在**仓库根目录**（含 `package.json` 和 `01_组长_架构与内核` 的那一层）执行：

```powershell
# 0. 首次拉取代码后安装依赖（严格按 package-lock.json，不漂移版本）
npm ci
# 注意：Electron 45 取消自动下载二进制，若 node_modules/electron/dist 为空，运行一次 npm start 会自动按需下载

# 1. 日常开发：拉起 Electron 桌面窗口（自动起 Vite 5173 → 拉起窗口 → 关窗自动清理）
npm start

# 2. 一键四步门禁（边界 AST → tsc --noEmit → Vitest 全量测试 → Vite 生产构建）
npm run verify

# 3. 单独跑某一项门禁
npm run check:boundary
npm run typecheck
npm test
npx vitest run --root . 01_组长_架构与内核/tests   # 只跑 01 的 6 个测试文件

# 4. 跨机一致性自检（stdout 严格输出 3 行 seed=... fingerprint=...）
npm run selfcheck

# 5. 生产构建与直接预览桌面生产模式
npm run build
npx electron .        # 直接加载根 dist/index.html（需先 build）

# 6. 桌面正式打包（输出到根 release/）
npm run pack:win          # Windows 便携版 SimOS-Portable-1.0.0.exe + 官方安装向导 SimOS-Setup-1.0.0.exe
npm run pack:portable     # 只快速打 Windows 便携版（不打 NSIS，省时）
npm run pack:mac          # macOS dmg/zip（只能在 macOS 上跑）
node scripts/pack_desktop.mjs --win --zip   # 打完 Windows 包并生成总交付 zip

# 7. 刷新仓库内的安装包分片（供组员 git pull 后双击 安装程序/安装SimOS.bat）
npm run bundle:installer  # 必须先执行过 npm run pack:win

# 8. 无头跑批 CLI（跑批器本体归 04，此处只是根 package.json 转调入口）
npm run exp -- --seeds 3  # 3 种子快速冒烟（231 局）；不带 --seeds 走 §8.3 自动校准正式模式

# 9. 合并四包为单树到指定临时目录（不改动任何成员源码目录）
node scripts/merge_mirror.mjs --repo-root . --out "$env:TEMP\simos-merged-tree"

# 10. Docker 辅助环境（可选加分项，需已安装 Docker Desktop）
docker compose run --rm experiments          # 容器内无头冒烟，结果写回 ./results
docker compose up -d web                     # http://localhost:8080 网页预览

# 11. Git 操作提示（若全局 gitconfig 配了未启动的本地代理 127.0.0.1:7897 导致 fetch/push 失败）：
git -c http.proxy= -c https.proxy= pull
git -c http.proxy= -c https.proxy= push origin main
```

> 脚本扩展名执行规则：`.mjs` 直接用 `node` 运行；`.ts` 用 `npx tsx` 运行。`npm start`（`dev-electron.mjs`）会启动 GUI 窗口，只在本机有桌面会话时手动运行，**不要放进 CI 跑批或 Vitest 用例里启动**。

---

## 12. 常见问题与排障 FAQ

**Q1：`npm start` 没弹出窗口，或者 Electron 报错立刻退出 / 终端只执行了纯 Node？**
- 先检查环境变量 `ELECTRON_RUN_AS_NODE`：如果你的终端是由某个 Electron 应用（如某些编辑器或 AI 客户端）内嵌拉起的 shell，环境里可能带着 `ELECTRON_RUN_AS_NODE=1`，导致 Electron 不启动 GUI 而直接当 Node 跑。`dev-electron.mjs` 已内置 `delete env.ELECTRON_RUN_AS_NODE`，若手动 `npx electron .` 遇到此问题，请在 PowerShell 执行 `Remove-Item Env:ELECTRON_RUN_AS_NODE`（bash 用 `env -u ELECTRON_RUN_AS_NODE ...`）后再启动。
- 提示找不到 `node_modules/electron/dist/electron.exe`：Electron 45 的 `npm ci` 默认不下载二进制，执行一次 `npm start` 会自动按需下载（约十余秒），也可手动执行 `npx install-electron`。

**Q2：`npm run verify` 到 Vitest 那一步，所有测试文件报 `Cannot read properties of undefined (reading 'config')` 或 `Vitest failed to find the current suite`？**
- 这是**运行环境变量污染**（Vitest 5 worker 线程初始化拿不到 worker state），不是业务代码坏了。常见诱因：宿主终端通过 `NODE_OPTIONS=--require=...` 给所有 Node 子进程注入了一段启动 shim，该 shim 干扰了 `worker_threads` 内的 Vitest 上下文；或者 `--root` / 测试目录传了包含特殊字符的绝对路径触发 Vitest 5 的路径解析异常。
- 处理办法：清除 `NODE_OPTIONS` 与 `ELECTRON_RUN_AS_NODE` 后运行，并使用**相对路径 `--root .`** 调用：
  ```powershell
  # PowerShell
  $env:NODE_OPTIONS=$null; $env:ELECTRON_RUN_AS_NODE=$null
  node node_modules/vitest/vitest.mjs run --root . 01_组长_架构与内核/tests 02_成员_进程线程与调度/tests 03_成员_内存管理与寿命策略/tests 04_成员_设备世界与可视化/tests
  ```

**Q3：`npm start` 报 `等待 Vite 开发服务器 http://127.0.0.1:5173 超时` 或端口被占？**
- `dev-electron.mjs` 使用 `--strictPort` 固定 `5173` 端口，被占用会立刻退出而不自动换端口（防止 Electron 连到别的项目页面）。用 `netstat -ano | findstr :5173` 找到占用 PID 结束后重试；若 30 秒超时但端口没被占，看终端里 Vite 自身的报错（例如依赖未装全、vite.config.ts 语法错）。

**Q4：组员运行打包好的 `.exe` 时提示“Windows 已保护你的电脑”（SmartScreen）？**
- 因为未购买商业代码签名证书。点 **“更多信息” → “仍要运行”** 即可（详见 §9.1）。软件完全离线运行，不需要联网，目标电脑也不需要装 Node。

**Q5：成员改了代码后，为什么 `npm start` 变了，但双击安装包里的程序还是旧的？**
- `安装程序/` 里的分片是**打包那一刻**的代码快照，不会随源码修改自动更新。需要先按 §9.3 的步骤重跑 `npm run pack:win` 和 `npm run bundle:installer` 并提交推送，组员重新 `git pull` 后重装才会更新。
- 同理，执行 `npm start` 加载的是实时 Vite 代码（改前端热更新）；而 `npx electron .` 加载的是 `dist/` 旧构建产物，改了源码后必须先 `npm run build`。

**Q6：我想给 `Kernel` 快照或 `PCB` / `MemorySnapshot` 加一个新字段给 UI 用，可以直接改 `types.ts` 吗？**
- 不可以直接提交。按分工规则向 01 提申请，说明字段名、类型、默认值和用途；由 01 修改 `types.ts`、同步 `kernel.ts`（如涉及快照聚合）并跑 `contract.test.ts` 与全量门禁后再合并。若涉及方案契约代码块中的接口，还需同步设计方案对应代码块文本，否则 AST 契约比对测试会拦截。

**Q7：为什么 `安装SimOS.bat` 要在中文系统写纯英文，而且要 CRLF？**
- Windows 中文版 `cmd.exe` 默认用 GBK（代码页 936）解析 `.bat` 文件，如果 bat 文件本身保存成 UTF-8（无 BOM）且里面写了中文命令或中文提示，cmd 会按 GBK 解码出乱码，甚至把多字节字符解析成命令分隔符导致语法错误。纯 ASCII + CRLF 能保证在任何区域设置的 Windows 10/11 上稳定执行；需要路径时一律用 `%~dp0`（bat 自身路径）和带引号的变量展开让 cmd 在运行时处理中文路径。
