# SimOS 内存管理与寿命策略工作区（`03_成员_内存管理与寿命策略`）

负责 SimOS 的内存底座、标准页表与地址映射、页片池与 Slab/Frame-Group 分配、整理回收、内存不变量、指标采样，以及生命周期观测、在线画像、寿命推断、主观选区和策略预设。

本目录对应四人分工中的 **03 工作包**。模块源码保持与最终工程一致的镜像路径，例如：

```text
03_成员_内存管理与寿命策略/src/core/memory/manager.ts
    ↔ 合并单树中的 src/core/memory/manager.ts
```

不需要、也不允许把本目录手工覆盖拷贝回 01 或其他成员目录。

---

## 1. 职责边界

### 03 负责

- `MemoryManager` 门面与内存生命周期闭环
- 标准 MMU `vpn → pfn` 页表、离散物理片组和三类映射表
- 公共 `FreePool`、G3 固定私有配额区与零预留寿命区
- Slab 槽位、Frame-Group、DMA 钉页延迟回收、队列句柄移交
- 非共享半满页两阶段合并腾空与真实 CPU 债务
- G4/G3/G1/G2/G6 与经典放置策略的内存行为
- 内存不变量 `I1~I4`、G3 私有配额守恒、字节守恒和指标采样
- `LifecycleMonitor`、`ProfileStore`、`LifecycleInferencer`
- `PolicyEngine`、`selectZone`、五开关真值表、K=2/3/5 区预设
- 无头实验专用的 Oracle 路由桥接与离线页置换算法内核
- 03 专项单测、集成测试、设计文档和问题闭环

### 不属于 03

| 内容 | 归属 |
| --- | --- |
| 公共契约 `types.ts`、内核总装 `kernel.ts`、PRNG、门禁与打包 | 01 |
| PCB、KSE/UCB、两级调度、互斥锁与信号量表 | 02 |
| `VirtualDevices`、页缓存索引、IRQ、系统调用桥、解释器、场景、UI、实验跑批器 | 04 |

如需修改公共契约，只能向 01 提议新增可选字段或新类型；03 不直接修改 `01_组长_架构与内核/src/core/types.ts`。

---

## 2. 当前文件说明

### 2.1 内存底座：`src/core/memory.ts` 与 `src/core/memory/`

| 文件 | 作用 |
| --- | --- |
| `memory.ts` | 内存模块统一门面，导出 `MemoryManager`、MMU 翻译和经典页置换内核 |
| `memory/manager.ts` | 分配、释放、映射、队列、DMA 延迟、整理、指标与全部内存状态总控 |
| `memory/pool.ts` | 公共 `FreePool`、G3 每区私有池、基础设施栈原池借还、物理片归属 |
| `memory/zone.ts` | K=2/3/5 寿命区配置、区运行时集合和页索引 |
| `memory/slab.ts` | 小对象槽宽、兼容过滤、三键选页及经典放置算法纯函数 |
| `memory/pagetable.ts` | VPN 段分配/归还、PTE 写入/删除、标准 MMU 地址翻译 |
| `memory/defrag.ts` | 两阶段安全合并：先确认目标空槽足够，再整页搬移并腾空源页 |
| `memory/invariants.ts` | `verifyInvariants('fast' \| 'deep')` 全量一致性检查 |
| `memory/metrics.ts` | 16 tick 周期采样、FreePool 水位与碎片时间积分 |
| `memory/classic_replacement.ts` | OPT/FIFO/LRU/Clock/LFU/MFU 离线页置换实验内核 |

### 2.2 寿命与策略：`src/core/policy.ts` 与 `src/core/policy/`

| 文件 | 作用 |
| --- | --- |
| `policy.ts` | 策略模块统一门面，隐藏内部目录结构 |
| `policy/engine.ts` | 组合 Monitor、ProfileStore、Inferencer 与 Router 的 `PolicyEngine` |
| `policy/lifecycle_monitor.ts` | 只消费已发生事件，维护 syscall/fd/I/O/CPU 行为画像与 `BehaviorTag` |
| `policy/profile_store.ts` | 32 槽寿命环形滑窗、自然释放样本和 `activeInFlight` 超龄观察 |
| `policy/inferencer.ts` | `ALPHA=8` 先验收缩、三概率归一、置信度与冷启动试探 |
| `policy/router.ts` | K=2/3/5 选区打分、压力微调、聚簇 `+25`、铁律优先与 Oracle 路由 |
| `policy/presets.ts` | 11 个论文实验组、3 个经典放置教学组与五开关真值表 |
| `policy/preset_types.ts` | `PolicyGroupId`、`PolicyPreset` 等策略内部类型 |

### 2.3 实验桥接：`tools/`

| 文件 | 作用 |
| --- | --- |
| `tools/oracle_policy.ts` | G5 先知寿命档参考路由；仅允许无头实验及 03 专项测试引用 |
| `tools/g5_bridge.ts` | 把世界任务序号查询与 G5 override 接到实验决策链 |

`oracle_policy.ts` 不进入普通 `src/core/policy` 在线路径，不得被桌面在线策略当作可部署算法。

### 2.4 专项测试：`tests/integration/`

| 文件 | 覆盖范围 |
| --- | --- |
| `b_memory.test.ts` | 页片池、MMU、整理、DMA、G3、队列、权限、锚点保护、深度不变量 |
| `c_policy.test.ts` | 盲测边界、画像学习、相位翻转、推断公式、选区、场景与解释器契约 |
| `memory_runtime.test.ts` | 内存运行时小规模冒烟：释放回池、DMA 延迟、自然释放表和队列 |
| `classic_policies.test.ts` | FF/BF/WF/NF/QF、聚簇证据、指标精度与六种页置换算法 |

当前 03 专项实测为 **4 个测试文件、52 个用例全部通过**。

### 2.5 文档：`docs/`

- `docs/SimOS项目ER图设计.md`：进程/执行流、地址空间、物理页、Slab、策略画像与实验产物的 Mermaid ER 图。

---

## 3. 模块结构

```text
                         ┌────────────────────┐
Kernel / syscall / world │ MonitorEvent / tick │
                         └─────────┬──────────┘
                                   ▼
                     ┌──────────────────────────┐
                     │ PolicyEngine             │
                     │ ├─ LifecycleMonitor      │
                     │ ├─ ProfileStore          │
                     │ ├─ LifecycleInferencer   │
                     │ └─ selectZone            │
                     └────────────┬─────────────┘
                                  │ AllocDecision
                                  ▼
┌──────────────┐       ┌──────────────────────────┐
│ MemoryDeps   │──────▶│ MemoryManager            │
│ 回调与只读视图 │       │ ├─ PagePool / Zones       │
└──────────────┘       │ ├─ Slab / Frame-Group     │
                       │ ├─ PageTable / MMU        │
                       │ ├─ Defrag / DMA / Queue   │
                       │ └─ Metrics / Invariants   │
                       └────────────┬─────────────┘
                                    │ ALLOC/FREE/QUEUE_TRANSFER
                                    ▼
                              回到 PolicyEngine
```

03 不直接读取 04 的 `pageCache`。缺片救急只能调用注入的 `MemoryDeps.reclaimCleanPageCache()`；缓存回收和索引删除仍由 04 的 `VirtualDevices` 执行。

---

## 4. 核心实现口径

### 4.1 三类片池模式

| `poolMode` | 代表策略 | 核心规则 |
| --- | --- | --- |
| `LIFETIME_ZONES` | G4、A1–A5、G5 | 所有物理片先归公共 `FreePool`；非空页按寿命区归属，空页立即解绑并归还 |
| `G3_QUOTA` | G3_FQ | 初始化按 K 固定切分 `privateFreePfns`；业务不得跨区借片；栈可跨区临时借用并按 `infraOriginZone` 原路归还 |
| `GLOBAL` | G1/G2/G6、C1/C2/C3 | 不分寿命区，占用片统一 `owner=-2`，`FreePool + owner=-2 === totalFrames` |

`owner` 始终为 `Int16Array` 整数编码：

- `-1`：公共空闲片
- `-2`：全局混放占用
- `0..K-1`：`zones[]` 寿命区下标

### 4.2 分配对象粒度

- `sizeBytes <= 2048`：按 64/128/256/512/1024/2048 档进入多槽 Slab 页。
- `sizeBytes > 2048`：领取多个离散物理片组成 Frame-Group，映射到连续 VPN 段。
- 内核缓冲区：独占 Frame-Group，固定挂 `KERNEL:ANCHOR`。
- 栈：走基础设施通道，不参与业务寿命学习；用户栈和内核栈分别映射到进程表、内核表。
- 共享块：统一映射到全局 `kernelSharedPageTable`，不参与非共享半满页整理。

### 4.3 标准 MMU

`PageTableEntry` 只含：

```text
{ vpn, pfn, refCount, zoneTag }
```

任何页内偏移都只来自虚拟地址：

```text
vpn = floor(VA / 4096)
off = VA % 4096
PA  = PTE[vpn].pfn * 4096 + off
```

PTE 中不存在 `byteOffsetInPage` 或 `blockId`。`BlockRecord.refCount` 与 `PTE.refCount` 是两套不同计数。

### 4.4 放置策略

- `G1_FF`：最小 PFN 的兼容未满页。
- `G2_BF`：剩余空槽最少、再最小 PFN。
- `G6_SITE_ONLY`：同 `allocSiteId` 最佳适应优先，未命中再全局最佳适应。
- `G3_FQ` / `G4_OURS`：同寿命区、同 `pageLifeClass` 硬过滤；按站点聚簇、填满优先、最小 PFN 三键排序。
- `C1_NF`：半满页和新页均沿 Next Fit 环形游标推进。
- `C2_WF`：选剩余空槽最多的兼容页，保留该算法真实的高碎片代价。
- `C3_QF`：精确尺寸桶内用 LIFO 热页栈复用最近新开/最近释放页，不是 First Fit 的别名。

`C1/C2/C3` 是桌面教学对照，不进入 77 组正式无头实验矩阵；正式论文结论仍以 G1/G2/G3/G6/G4/G5 和 A1–A5 为准。

### 4.5 清理、整理与真实成本

- 仅 `pageKind === 'USER_PRIVATE'` 且 `pinnedSlotCount === 0` 的页参与槽位整理。
- 单轮上限为最多 16 页且最多搬移 64 个槽位。
- 仅当目标可用空槽总数足够时才执行整页搬移，不做亏本半成品迁移。
- `compactCpuTicksSpent === 2 * movedSlots`；普通调用给发起 KSE 记债，世界桥代表 KSE 不记个人债但计入全局总债。
- `dmaPinCount > 0` 时禁止释放和搬移；退出清理转 `KERNEL:DEFERRED_RECLAIM`，IRQ1 解钉后再回收。

### 4.6 不变量与指标

- `verifyInvariants('fast')`：页片计数、归属、生存页和持有者桶的快速核对。
- `verifyInvariants('deep')`：页面、PTE、MMU 字节映射、三类映射表、句柄/DMA、G3 配额与字节守恒全量核对。
- `SAMPLE_STRIDE = 16`。
- `strandedWastePermille` 的采样千分比保留完整精度，期末求均值时再取整，避免小于 1‰ 的非零滞留被逐点归零。
- `phaseFlipLag*` 在 MemoryManager 中默认 `-1`，由 04 无头评测外层据相位轨迹离线填入。

---

## 5. 生命周期与策略口径

### 5.1 事件输入

`PolicyEngine.onKernelEvent()` 是策略侧唯一事件入口：

```text
EXEC / SPAWN / SYSCALL / SCHED_STAT / ALLOC / FREE /
FD_CHANGE / KERNEL_TASK / QUEUE_TRANSFER
```

事件由 01 总装单路分发，03 不得再绕过 PolicyEngine 重复喂 Monitor。

### 5.2 在线画像

- 上下文键固定为 `U|allocSiteId` 或 `S|allocSiteId`，不拼 `behaviorTag`。
- 只有 `SYS_FREE` 与 `TIMER_FREE` 进入 32 槽寿命滑窗。
- `EXIT_RECLAIM`、`CACHE_LRU`、`ANCHOR_CLOSE` 只清在途记录，不把策略自身淘汰结果学成任务寿命。
- 在途超龄证据实时查询，不持久累加；`overdueCap` 随滑窗样本增多衰减至 0。
- `enable_online_profile=false` 时关闭滑窗样本与超龄证据，只保留行为先验和冷启动试探。

### 5.3 推断与选区

- 行为先验共 7 类，三概率严格相加为 1000。
- `ALPHA=8`，置信度封顶 950‰。
- 冷启动仅在少量强方向行为下试探 FAST/SLOW，其余保守落 UNKNOWN。
- K=3 时 UNKNOWN 优先落 `Z_NORMAL`；K=2 退化时落 `Z_SLOW`。
- `enable_context_cluster` 同时控制：
  - `selectZone` 的精确 `+25` 聚簇分；
  - 页内第一键“同 `allocSiteId` 优先”。
- 选区 `+25` 必须同时匹配 `slotSize`、`lifeClass`、`allocSiteId`，且证据只统计本区非共享未满页。

### 5.4 五开关均为真实接线

| 开关 | 真实消费点 |
| --- | --- |
| `enable_behavior_trace` | `PolicyEngine` 读取并传给 Monitor/ProfileStore，关闭后行为标签退化为 `BT_UNKNOWN` |
| `enable_online_profile` | ProfileStore 停止学习，Inferencer 将闭环与超龄证据全部置零 |
| `enable_anchor_bind` | 总装门控 04 页缓存按需 LRU 回收；关闭后仍保留 fd 关闭语义回收 |
| `enable_context_cluster` | `selectZone` 的 `+25` 与 `pickLifetimePage` 的站点第一键 |
| `enable_compaction` | `PolicyEngine.onTick` 非紧急建议与 `MemoryManager` direct reclaim 合并入口 |

### 5.5 离线页置换演示

`classic_replacement.ts` 实现：

- OPT
- FIFO
- LRU
- Clock/Second Chance
- LFU
- MFU

该模块只接收显式页号访问序列并返回命中、缺页、淘汰与逐步驻留轨迹，不读取在线运行中的未来计划，不修改真实 `BlockRecord`。OPT 通过 `usesFutureKnowledge=true` 明确标记为离线理论参考，不得接回在线 `PolicyEngine`。

---

## 6. 跨目录接口与修改规则

1. **只在 `03_成员_内存管理与寿命策略` 内修改本工作包文件。**
2. 03 的公共源只依赖 01 的 `types.ts`；不反向导入 02 调度内部或 04 的 `devices.ts`、`kernel.ts`、`ui/`。
3. `policy/` 遵守 AST 白名单：只允许同目录 `./...`、01 的类型/PRNG 规范路径，不引用未来释放时刻、场景负载提示或 `oracle_policy`。
4. 04 只能通过 `IMemoryManager`/`MemoryManager` 公开方法和 `MemoryDeps` 回调与 03 交互：
   - 页缓存回收：`reclaimCleanPageCache(targetFrames)`
   - DMA：`pinBufferForDma` / `completeDmaIo`
   - OOM：`recordMacroOomReject`
   - 释放：`sysFree` / `releaseNaturalByTimer` / `kernelFreeInternal`
   - 队列：`pushQueue` / `popQueueForReceiver` / `drainGlobalQueues`
5. 不提交 `node_modules`、`dist`、`results` 或个人临时文件。
6. 不新建子包 `package.json`，不修改根配置与打包脚本。

根工程已支持四包原地编译；不要按旧流程把 02/03/04 手工复制进 01。需要单树构建时由根 `scripts/merge_mirror.mjs` 在临时目录完成。

---

## 7. 常用命令

以下命令均在仓库根执行。

```powershell
# 完整四步门禁：边界 AST → tsc → 全仓 Vitest → Vite 构建
npm run verify

# 只跑 03 专项测试（当前 4 文件 52 用例）
npx vitest run .\03_成员_内存管理与寿命策略\tests

# 只跑某一类 03 测试
npx vitest run .\03_成员_内存管理与寿命策略\tests\integration\b_memory.test.ts
npx vitest run .\03_成员_内存管理与寿命策略\tests\integration\c_policy.test.ts
npx vitest run .\03_成员_内存管理与寿命策略\tests\integration\memory_runtime.test.ts
npx vitest run .\03_成员_内存管理与寿命策略\tests\integration\classic_policies.test.ts

# 严格类型检查
npm run typecheck

# 边界、禁止 any、防随机时钟、防未来字段泄漏与 Oracle 隔离
npm run check:boundary

# 3 种子 × 77 组合 = 231 局全矩阵冒烟（正式全量应不带 --seeds）
npm run exp -- --seeds 3

# 无筛选正式模式：先校准，再按 §13.2 选择 30 或 20 种子
npx tsx .\04_成员_设备世界与可视化\tools\run_experiments.ts --workers 16
```

`run_experiments.ts` 属于 04。03 改动后建议至少运行 03 专项测试与根 `npm run verify`；涉及策略数值或性能变化时，再由 04/01 安排全矩阵实验。

---

## 8. 03 测试重点

`tests/integration/b_memory.test.ts`：

- 零预留池、G3 私有配额、空区零页、字节守恒
- 标准 MMU、无页内偏移字段、共享/内核三类映射表
- 两阶段整理、旧 VPN 回收、非共享与钉页安全
- DMA 延迟回收、僵尸页表、退出幂等
- 队列 FIFO、所有权移交、跨进程私有块拒绝
- 锚点 `KERNEL:ANCHOR` 与栈块释放/入队保护
- UAF、幽灵映射、重复释放和深度不变量

`tests/integration/c_policy.test.ts`：

- 未来盲测等价、上下文键稳定、自然释放样本过滤
- 32 槽相位翻转、超龄共享额度与 A1 关闭在线证据
- K=2/3/5 打分、置信度收缩、压力微调、精确聚簇 `+25`
- 策略预设、五开关真值表、G3/G4 单因子一致性
- 场景与解释器联动契约

`tests/integration/memory_runtime.test.ts`：

- 小对象释放后 FreePool 恢复
- DMA 拒绝释放与解钉后延迟回收
- 自然到期表稳定排序
- 队列所有权与 `INCOMPATIBLE` 队尾回移

`tests/integration/classic_policies.test.ts`：

- FF/BF/WF/NF/QF 真实行为差异
- Quick Fit 热页栈与 G1_FF 的可观测不同
- 聚簇证据复合键与指标采样精度
- OPT/FIFO/LRU/Clock/LFU/MFU 轨迹与确定性平局

方案 §12.1 中属于 03 的精确同名用例均已覆盖，尤其是：

```text
test_pool_invariants_zero_reservation
test_kernel_anchor_tag_and_stack_release_guard
test_g3_fixed_quota_isolation
test_stack_infrastructure_pool_not_in_business_quota
test_sliding_window_phase_flip
test_overdue_transient_decay_and_no_double_count
test_free_uses_blockindex_natural_free_samples
test_future_blindness_equivalence
```

---

## 9. 交付检查表

- [ ] 只修改 03 目录内文件
- [ ] 新逻辑旁保留中文注释，说明不变量、平局规则或失败回滚
- [ ] 不新增 `any`、`@ts-ignore`、随机源或墙钟读取
- [ ] 不在策略层读取未来寿命、Oracle 计划或场景负载提示
- [ ] 释放/整理/队列/DMA 改动运行 `b_memory.test.ts`
- [ ] 画像/推断/选区/预设改动运行 `c_policy.test.ts`
- [ ] 放置策略或指标改动运行 `classic_policies.test.ts`
- [ ] 03 专项 4 文件 52 用例通过
- [ ] 根 `npm run verify` 四步门禁通过
- [ ] 需要提交时只暂存 `03_成员_内存管理与寿命策略` 下的改动
