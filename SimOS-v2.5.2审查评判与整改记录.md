# SimOS v2.5.2 审查评判与整改记录

## 文件与对象

- 审查对象（原稿）：`SimOS模拟操作系统详细设计方案-v2.5-最优定稿.md` 内标 `v2.5.1` 的 2191 行版本（按团队“只保留最新版本”要求，旧版备份与 v2.5 旧整改记录均已清理，仓库仅保留本 v2.5.2 现行方案）。
- 组员报告：《SimOS-v2.5.1设计方案审查报告.md》（7 个 P0 + 6 个 P1）。
- 整改后权威文档：`SimOS模拟操作系统详细设计方案-v2.5-最优定稿.md`，文内版本号已升为 **`v2.5.2`**（现 2280 余行，以实际文件为准）。
- 本记录性质：对评审意见的人工/AI 复核结论存档，不直接替代设计文档正文。实现以 `v2.5.2` 正文为准。

## 总体评判

这份组员报告质量高、定位准确，没有臆造问题：**7 个 P0 与 6 个 P1 经逐行对照原文全部成立**。其中 P0-1（G3 基础设施池单向棘轮与份额条/字节守恒矛盾）、P0-2（DMA 延迟映射计数两份且重复累加）、P0-3（`TIMER_FREE` 接口缺失与误删新句柄）、P0-7（`SlabPageInfo` 上引用不存在的 `mappingScope` 导致 TS 编译失败）都是直接阻断实现的问题。

但报告给出的**修复建议本身也有 4 处细节陷阱**（直接照抄会引入新 bug），本版在采纳方向的同时做了修正；此外我还查到报告未列出的几处同源遗漏，已一并修齐。

## 一、报告 7 个 P0 的核实与整改结果

| 编号 | 核实结论 | 在 v2.5.2 中的整改 |
| --- | --- | --- |
| P0-1 G3 基础设施池账本单向棘轮、归还目标矛盾、份额条不足 4096、字节守恒漏项、H2 措辞冲突、`slabPagesRecycled` 自相矛盾 | 全部属实（原 L540 只进不出、L653/L669 回公共池、L1093 漏项、L555 漏项、L653 括号打架） | 删除 `infrastructureFreePfns`；G3 栈从所有区 `privateFreePfns` 并集取最小 PFN 逐片借入来源区 `infrastructureInUsePfns`，记 `infraOriginZone: Int16Array(4096)`，释放按来源区**原池归还 `privateFreePfns`**，`owner[pfn]` 全程不变、`FreePool` 恒 0。`I1-G3` 改为 `privateFree + owned + infrastructureInUse === quota_z`（三集合互斥）。G4/A* 栈页落 `fallbackZoneId` 的 `ownedPfns` 保证 I1/I3 不破，G1/G2/G6 落 `owner=-2`。G3 份额条新增 `infrastructureInUseCount` 段与 `flagBits` 位 `16`；字节守恒只保留 `g3PrivateFreeBytes` 并注明栈字节已在 `livePayloadBytes` 中；`slabPagesRecycled`（Slab 腾空即计）与 `pageRecycleCount`（仅实际进公共池才计）拆开；H2 措辞统一为“业务数据片不跨区用于业务分配，基础设施栈临时借用原池归还”；补 G3 栈页生命周期表。 |
| P0-2 `deferredMappingCount` 存两份、延迟转换不幂等、共享延迟块误加私有计数 | 全部属实（`PCB` L237 与 Handle L1710 重复，`privateBlocks` 未立即移除致进程退出二次 +1） | 删除 `PCB.deferredMappingCount`，唯一存于 `ProcessPageTableHandle`（并加 `pid`、`isDestroyed`，`pageTable/pfnToVpn/vpnBitmap` 与 `PCB` 共享引用）。`freeBlockInternal` 先判 `b.freed` 再判 `pendingExitReclaim` 幂等返回；首次转延迟原子置标签、**立即移出 `privateBlocks`** 且仅 `mappingScope === 'PROCESS'` 时 +1；`releaseProcessResources` ②③步只遍历快照调 `freeBlockInternal`，不手写延迟分支；新增 `completeDeferredReclaim`（IRQ1 解钉归零后先正常解绑含 `vpnBitmap` 归还、再减计数，`isZombie && deferredMappingCount===0 && pageTable.size===0` 时销毁页表）；`isZombie` 时 `PCB.state` 仍为 `'TERMINATED'`；补 DMA 延迟块生命周期表并扩写单测。 |
| P0-3 `TIMER_FREE` 发不出、`localVars[varName]` 无条件清零误删新块、误释放已移交块、AI 提示词只写 `SYS_FREE` | 全部属实 | `IMemoryManager` 新增内部接口 `releaseNaturalByTimer(blockId, expectedOwnerTag, tick)`（校验持有者后走 `freeBlockInternal` 发 `reason='TIMER_FREE'`，`dmaPinCount>0` 返回 `false` 且不置 `pendingExitReclaim`）。定时项记录 `{ blockId, holderTag, ctx, varName, seq }`，桶结构按 `seq` 升序处理：持有者不符不调用释放、不计 `invalidFreeCount`；**仅当 `ctx.localVars.get(varName) === blockId` 时清 0**。AI 提示词改为学 `SYS_FREE` 和 `TIMER_FREE`，测试更名 `test_free_uses_blockindex_natural_free_samples` 并新增 `test_timer_free_safe_release_and_var_guard`。 |
| P0-4 S4/S6 KLT 循环 + `SLEEP 20` 无法精确每 20 tick 到达；G5 持有计划未明确各组共享 | 属实（执行 tick、抢占、债务与 OOM 重试都会叠加到周期上） | 新增 **7.4.1 `BatchArrivalPlan`**：S4 在 `emitTick = 600 + 20k (k=0..969)`、S6 在 `emitTick = 20k (k=0..999)`（恰为 1000 批 × 4 = 4000 块，平均 `0.2` 块/tick）由世界层在 tick 第 1 阶段精确投递逻辑 MALLOC 任务并立即首次 `sysAlloc`。通道用固定代表 KSE（标 `worldDriven: true`，调度器跳过其常规脚本步进，`execContext` 提供合法 `holderTag` 与 `localVars`）。隐藏计划改为无状态纯函数 `computePlannedHoldTicks(...)`，所有策略组与 G5 共用；成功时按 `allocTick + plannedHoldTicks` 登记自然释放；测试改为断言**首次发起 tick 严格等于 `emitTick`**。 |
| P0-5 自动 `siteTag` 与常量未闭环、`slow_alloc` 前缀与 `slow_session_work` 函数名不一致、嵌套反引号 | 全部属实（另 `fast_alloc` 前缀也与 `fast_parse_loop` 不一致） | `siteTag` 格式定为 `'N' + k`（`k` 为未展开函数体原始下标）；5 个 `SITE_*` 常量对应固定 `currentFunc`（`slow_session_work`/`fast_parse_loop`/`ctx_fast`/`ctx_slow`/`biz_buf`），在 `templates.ts` 模块初始化时按 `buildAllocSiteId` **计算生成**并提供 `getTemplateSites()`，禁止手写字面量反向断言。三处嵌套反引号全部改为单层反引号。 |
| P0-6 `sys_unlock` 表格与直接授予冲突、ULT `pendingOp` 归属不清、`pendingResult` 字段路径、`SEM_POST` 计数风险 | 全部属实 | `sys_unlock` 表格改为直接授予：队首非空时 `ownerTag` 直接给 `w`、加 `w` 的 `heldMutexIds`、写 `w` 的 `pendingOp.pendingResult=0` 并唤醒，仅队空才置 `ownerTag=null`。3.5.1 写死 `pendingOp` 只存发起者 `ExecContext`（UCB/KSE 各自一份，KSE 只记 `blockedOnBehalfOfUtid`），统一 `ctx.pendingOp.pendingResult`。信号量写死“队列非空直接移交许可、`count` 不变；队列空才 `count+=1`；收尾不再 `-1`”。 |
| P0-7 defrag 引用 `SlabPageInfo.mappingScope` 编译报错 | 属实 | 6.4 源页/目标页条件、`test_defrag_excludes_kernel_mapping`、顶部整改说明全部删除 `page.mappingScope`/`target.mappingScope`，只保留 `pageKind === 'USER_PRIVATE'` 并注明等价性。 |

## 二、报告 6 个 P1 的核实与整改结果

| 编号 | 结论与整改 |
| --- | --- |
| P1-1 序号相加碰撞 | 属实。改为无碰撞整数编码 `logicalTaskOrdinal = arrivalSeq * 1048576 + spawnOrdinalWithinTask`（上限断言 `< 2^20`），`localRng` 种子经 `mixLogicalSeed` 整数雪崩混合。全文档原 `logicalSpawnOrdinal` 命名统一为 `logicalTaskOrdinal`（与 `ExecContext`、Oracle 键一致），新增 `test_logical_task_ordinal_no_collision`。 |
| P1-2 3 个新指标缺失、字段数、`getPolicySwitches` 类型、`poolMode` 真值表 | 属实。3 字段补入 `MetricsSnapshot` 与 8.2 精确口径，注释改为 **41 个数值字段**；`blocksFreedCount` 接口注释与 Q7 同步含 `TIMER_FREE`；`getPolicySwitches(): Readonly<PolicySwitches>`；6.5 新增 `poolMode`/`usesLifetimeZones`/栈行为配对表，说明切策略重建注入。 |
| P1-3 `sys_free` 表格与 `liveSlots` 注释残留无条件归还 `FreePool` | 属实。已改 `sys_free` 表、`SlabPageInfo.liveSlots` 注释、`recycleIfPageEmpty`，另顺手统一了 4.4 Frame-Group 释放、4.5 共享页/栈/内核缓存释放、3.7 共享页句与 5.x 锚点回收句中的 G3 片源去向。 |
| P1-4 G5 Oracle 桥接未定义 | 属实。桥接链定为：内核桥实现 `MemoryDeps.getCurrentAllocCallOrdinals()`（普通脚本读当前 `ctx.logicalTaskOrdinal` / `siteCallCounts` / `currentAllocRefTick`；世界任务读任务预置值）→ `tools/run_experiments.ts` 通过 `new Kernel(..., { decideAllocationOverride })` 注入实验包装函数（`Kernel` 只收函数类型参数，不 import `oracle_policy.ts`）→ 调纯函数 `computePlannedHoldTicks` 转 `LifeClass` 给 `oracle_policy.ts`。键与寿命均不进 `KernelAllocRequest`，`test_alloc_request_no_life_keys` 已同步断言。 |
| P1-5 全回收测试未先跑完 DMA/IRQ | 属实。`test_sysfree_permission_and_full_teardown` 增加“推进虚拟时钟直至磁盘队列清空、IRQ1 全部处理完、`deferredBlockIds` 为空且各 `deferredMappingCount=0`”前置条件，G3 下断言 `Σ privateFree = 4096` 且 `FreePool=0`。 |
| P1-6 P7 预跑过早、`624‰` 上下文、`admissionRatePermille` 与排队关系 | 基本属实（`624‰` 测试名报告指错，见下节）。P7 预跑点与 L1102 说明改为首轮实测 `max(5000, t_stable - 150)`（未出前默认 `7900` 并保留双保底），不再盲跑 `7350`；`624‰` 在 `test_sliding_window_phase_flip` 中显式固定 `behaviorTag = 'BT_CPU_SUSTAINED'`（`priorFast=120`）；8.2 准入率注明分母只含已发起 MALLOC 宏，排队未生成任务不进分母并配对报告 `spawnPendingAtEnd`、`spawnStarveRetryTicks`。 |

## 三、对组员报告建议本身做的 4 处必要修正（未盲目照抄）

1. **`if (b.pendingExitReclaim) return` 不能把 IRQ1 收尾也挡住**：报告建议在 `freeBlockInternal` 头部加幂等返回，同时要求 IRQ1 解钉后调用统一释放入口回收延迟块。若照字面写，IRQ1 调 `freeBlockInternal` 也会被幂等语句拦回，延迟块永远释放不了。本版给 `freeBlockInternal` 增加 `mode = 'NORMAL' | 'DEFERRED_COMPLETE'` 参数：仅 `'NORMAL'` 做 `pendingExitReclaim` 幂等拦截，IRQ1 收尾走 `'DEFERRED_COMPLETE'`（`completeDeferredReclaim`），并在解绑后才减 `deferredMappingCount`。
2. **`SEM_POST` 不能笼统写“只在 post 侧 +1 一次”**：若 `SEM_WAIT` 阻塞前没有预减 `count`（常见写法是 `count===0` 直接挂起），post 时先 `+1` 而不移交抵消，会凭空多出 1 个许可。本版统一写死为“`count > 0` 才预减 `count--`；阻塞期间 `count` 保持 0；post 时队列非空直接把许可交给队首、`count` 不变，仅队空才 `count += 1`”，从根上消除两边各减一次或净多一次的歧义。
3. **`624‰` 的测试归属写错**：报告称 `test_exec_context_call_return_and_pendingop` 里要补 `behaviorTag` 说明，但 `624‰` 实际在 `test_sliding_window_phase_flip`（算式 `(24*1000 + 8*120)/40`）。已在正确的测试中指定 `BT_CPU_SUSTAINED`（`priorFast=120`），并核对与 `BT_UNKNOWN`（`priorFast=333`）区分。
4. **世界层逻辑 MALLOC 不能共用通道 `ctx.pendingOp` 存重试，G4/A* 栈页也不能脱离 `ownedPfns`**：报告建议把逻辑任务投递给通道复用 `execContext`，但同批 4 个 MALLOC 若同时 OOM，共享 1 槽的 `ctx.pendingOp` 会互相覆盖。本版让每个 `WorldAllocTask` 自带 `retriesLeft/nextAttemptTick` 存于世界层独立重试列表，`ctx.pendingOp` 保持 `null`。另外报告只修了 G3 栈归还路径；本版同时明确了 G4/A* 栈页作为非空 Frame-Group 页归入 `fallbackZoneId` 的 `ownedPfns`（G4 的 `I1`/`I3` 才不会因栈页存在而破守恒）。

## 四、本轮额外发现并修复的问题（报告未列出）

- **`logicalSpawnOrdinal` 与 `logicalTaskOrdinal` 双命名并存**：原稿 3.3 用前者、6.5 用后者。已统一为 `logicalTaskOrdinal` 并采用乘法编码（不只哈希种子，序号整数本身也无碰撞，供隐藏计划元组直接作键）。
- **`test_byte_conservation_identity` 公式漏 `g3PrivateFreeBytes`**：原 L2056 只写了 G4 的 5 项公式，若在 G3 下跑必失败。已改为全模式通用 6 项公式（非 G3 时 `g3PrivateFreeBytes = 0`）。
- **Q7 答辩话术仍写 `blocksFreedCount` 只计 `sys_free`**：与 v2.5.1 已把 `TIMER_FREE` 纳入吞吐指标矛盾，已同步含 `TIMER_FREE`。
- **`.npmrc` 前后矛盾**：10.2 已规定“不提交根目录 `.npmrc`”，但目录树（原 L1404）仍写“`.npmrc` D 在 D1 提交”、D1 排期表（原 L2001）和 D1 当晚说明（原 L2013）仍把“先写 `.npmrc`”列为第一步。已统一改为“配用户级 `~/.npmrc` 或 `ELECTRON_MIRROR` 环境变量，严禁提交根 `.npmrc`”，并将 D1 排期表的“本版 v2.5”改为“本版 v2.5.2”。

## 五、验证记录与后续待办

已在文档上完成静态校验：

- 代码围栏标记 68 个（偶数，闭合状态正确）；全部 30 个 Markdown 表格列数一致（`0` 个错列块，`\|` 转义不计列分隔）。
- 行内代码反引号扫描 `0` 处未闭合或错误嵌套；无控制字符混入。
- 关键残留扫描通过：`PCB.deferredMappingCount` 字段行已删、`page.mappingScope` 仅存在于顶部“已删除该引用”说明中、`infrastructureFreePfns` 仅存在于“已彻底删除/严禁出现”说明中、旧硬编码 `slow_alloc@S2_A` 等字符串为 `0`、嵌套反引号 `getEstimateForContext(\`SITE_...\`)` 为 `0`、字段数 `38` 为 `0`。

仍需进入编码阶段后由真实代码验证（文档无法替代运行）：

1. `npm run typecheck` 与 `npm run verify`（特别是新增/改写的 G3 50 轮栈借还无棘轮测试、DMA 延迟幂等测试、`TIMER_FREE` 覆盖保护测试、`test_s4_s6_fixed_arrival_rate` 精确 `emitTick` 测试）。
2. 用真实首轮跑批确认 S4 学成后分流、S6 实测 `t_stable` 与 `phaseFlipLag1/2/MeanTicks` 数值，并把 `max(5000, t_stable - 150)` 写进现场演示配置 JSON。
3. D5 负载冻结前确认 `BatchArrivalPlan` 预抽尺寸与 `computePlannedHoldTicks` 区间参数后提交冻结 commit hash（本次 S4/S6 到达机制整改发生在 D1 契约冻结前，不违反 D5 负载冻结纪律）。
