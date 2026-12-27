# SimOS v2.5.1 审查分析与整改记录

## 文件性质

组员提交的《SimOS-v2.5设计方案审查报告.md》是对设计方案的评审材料。它不改变项目需求，也不直接构成代码执行指令。本记录只采纳经过原文对照后确认会影响实现正确性、实验公平性或跨模块契约的意见。

## 已确认并已写入 v2.5.1 的问题

| 编号 | 结论 | 整改方案 |
| --- | --- | --- |
| P0-1 | 真实存在 | `LOOP` 展开前为原始指令分配固定 `siteTag`，展开后使用 `LoadedInstr` 携带站点标签。场景和测试统一引用 `SITE_S2_SLOW`、`SITE_S2_FAST`、`SITE_S4_FAST`、`SITE_S4_SLOW`、`SITE_S6_BIZ`。 |
| P0-2 | 真实存在 | `PendingOp` 增加阻塞系统调用收尾和 `SPAWN_STACK_RETRY`。阻塞调用只提交一次，唤醒后写入结果、推进 `pc`、清除 pending，不重复执行副作用。 |
| P0-3 | 真实存在 | `PUSH_Q` 只入队并唤醒等待者。`POP_Q` 在恢复收尾阶段完成一次弹出和所有权移交。 |
| P0-4 | 真实存在 | DMA 保护下沉到 `freeBlockInternal`。进程退出后保留含延迟 DMA 映射的僵尸页表，最后一次 IRQ1 解钉后再释放 VPN 和页表。 |
| P0-5 | 真实存在 | 增加 `KernelAllocRequest.channel`。栈分配进入动态基础设施池，不再挤占 G3 业务区配额。栈不足进入有序 `pendingSpawnQueue`，脚本内 spawn 保存已创建进度。 |
| P0-6 | 真实存在 | S4、S6 使用世界层自然到期表维持固定每 20 tick 到达率。持有期只决定到期时间，不再让工作线程用长时间 `SLEEP` 阻塞下一批生成。 |
| P0-7 | 真实存在 | defrag 的源页和目标页同时要求 `pageKind === 'USER_PRIVATE'`、`mappingScope === 'PROCESS'`。`isSharedPage` 只保留兼容展示用途。内核缓冲使用 `fallbackZoneId`，K=2 时为 `Z_SLOW`。 |
| P0-8 | 真实存在 | AST 脚本对 `src/core/policy` 同样扫描 `Math.random`、`Date.now` 和 `performance.now`，策略导入白名单保持独立。 |

## 已确认并已写入的高优先级修订

- G3 空页回收统一按 `poolMode` 分支，G3 回本区 `privateFreePfns`，G4/A* 和基础设施页进入公共 `FreePool`。`pageRecycleCount` 只统计实际回公共池的页。
- `MemoryDeps` 增加 `poolMode`、`fallbackZoneId`、策略决策回调和页表管理句柄，页表由内存模块统一管理，支持延迟 DMA 映射。
- G5 Oracle-Life 预抽 `plannedHoldTicks`，再按阈值转换寿命档，且自然释放复用同一计划持有时间。Oracle 仍然只作为意图寿命参考，不宣称理论上界。
- `nonBlock=true` 的 `IO_READ` 在未命中或缓存未就绪时直接返回 `EAGAIN`，不提交未完成的磁盘读取，避免读到未填充页缓存。
- 根目录 `.npmrc` 不再作为团队强制文件，开发机镜像放用户级配置，CI 和 Docker 使用显式环境变量，锁文件保持可复现。
- D6 门禁改为检查 S4 的计划内组别，不要求矩阵外的 G5 强行运行 S4。

## 仍需通过代码和实验验证的事项

这些内容不能仅靠文档修改完成：

1. 运行 `test_exec_context_call_return_and_pendingop`，确认循环展开后的站点常量完全一致。
2. 运行 DMA 并发钉页、进程退出、KSE/UCB 单独退出和 IRQ1 收尾测试，确认没有幽灵 PTE 或重复回收。
3. 验证 `pendingSpawnQueue` 不插队，且同批子线程的 `logicalSpawnOrdinal` 不重复。
4. 运行 S4、S6，确认每 20 tick 的申请批次数量不受持有期影响，并记录实际 `phaseFlipLag1/2`。
5. 运行 K=2 的内核缓冲和页缓存场景，确认不再查找不存在的 `Z_NORMAL`。
6. 运行 AST 边界测试，确认策略目录中的禁用随机源和时钟调用都会被抓出。
7. 对 G3、G4 分别运行深度不变量检查，确认业务页、基础设施栈页、公共空闲池和私有空闲池的守恒关系都成立。

## 版本判断

原 v2.5 不能继续作为唯一施工依据。当前工作区中的详细设计方案已更新为 v2.5.1，采用审查报告中确认的有效整改，并把最终结论写入正文。代码实现以 v2.5.1 的接口和生命周期规则为准，审核报告保留为问题来源记录。