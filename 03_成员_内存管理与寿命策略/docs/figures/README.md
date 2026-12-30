# 03 逻辑 E-R 配图说明

SimOS 是纯内存 TypeScript 仿真器，没有关系数据库持久化。以下三张图均为**逻辑 E-R 视图**：`[PK]` 仅表示逻辑标识键，`[FK]` 仅表示逻辑引用，不对应物理数据库外键约束。

三图统一采用：白底、直角细边框、无阴影、无渐变、无图内主标题；中文 SimSun，西文与数字 Times New Roman；字段正文 9.0 pt，框标题 9.0～9.2 pt；物理宽度 15.0 cm；逻辑行距 40 单位（约 11.34 pt）、框头高 48 单位、底部留白 14 单位；同时输出矢量 SVG、矢量 PDF 与 600 dpi PNG。脚本以 `POS[name]=(left,bottom,right,top)` 保存框边界，连线均从框边界锚点派生。图内只保留一行图例，详细口径全部写在下列图注中；上下多余留白按实体最高/最低边界加 50 单位自动裁切，且保持 1 逻辑单位 = 0.01 cm。

## 1. 核心数据结构与 MMU 逻辑 E-R 图

- 脚本：`generate_er_diagram.py`
- 图件：`paper/fig_memory_lifetime_er.{svg,pdf,png}`
- 画布：15.0 × 14.62 cm
- 核心实体：`PCB`、`PROCESS_TABLE`、`PAGE_POOL`、`BLOCK_RECORD`、`PTE`、`PHYSICAL_FRAME`、`ZONE_RUNTIME`、`SLAB_PAGE_INFO`

建议图题：

> 图 x-x SimOS 内存管理与寿命策略核心逻辑数据结构关系

建议图注：

> 注：本系统无关系数据库持久化，本图为逻辑 E-R 视图，`[PK]` 表示逻辑标识键，`[FK]` 表示逻辑引用关联，不对应物理数据库外键约束。`PROCESS_TABLE` 对应 `ProcessPageTableHandle`；标准 MMU 中单个 `PTE` 只指向一个 `pfn`，多个 PTE 可映射同一共享物理帧，故为 `N:1`；一个 `BLOCK_RECORD` 按 `vpnCount` 对应 `1..N` 条 PTE，反向一个 PTE 至多对应一个逻辑块。`PHYSICAL_FRAME` 中带 `*` 的 `owner/fillPermille/flagBits` 是 `getRenderSnapshot()` 按 pfn 索引的并列数组元素，并非独立帧对象属性。`BLOCK_RECORD.handleHolders` 是 `Set<string>` 标签集合，不另建持有者表；`SLAB_PAGE_INFO.pageLifeClass` 与请求侧 `AllocDecision.lifeClassUsed` 是两个不同字段。`ZONE_RUNTIME` 的私有空闲集合仅在 G3 固定配额模式非空。

## 2. 生命周期学习与分配决策逻辑 E-R 图

- 脚本：`generate_lifecycle_er.py`
- 图件：`paper/fig_lifecycle_decision_er.{svg,pdf,png}`
- 画布：15.0 × 15.72 cm
- 核心实体：`PCB`、`ObservedProcessProfile`、`BlockRecord`、`BlockIndexEntry`、`ContextStat`、`AllocDecision`、`AllocOutcome`、`ZoneConfig`

建议图题：

> 图 x-x 生命周期观测、上下文画像与分配决策逻辑数据关系

建议图注：

> 注：本系统无关系数据库持久化，本图为逻辑 E-R 视图。`ContextStat.contextKey = (S|U) + allocSiteId`，刻意不包含 `behaviorTag`，以免同站点样本被行为阶段切碎；`ObservedProcessProfile.behaviorTag*` 是 `LifecycleMonitor` 的派生值，仅作为行为先验输入，不参与 `ContextStat` 聚合。`BlockIndexEntry` 对应 `ProfileStore.blockIndex` 的表项。`AllocDecision` 仅含 `targetZoneId/lifeClassUsed/reasonCode/reasonText/zoneScores/requestPageMerge` 六个接口字段，不含 `tick` 或 `blockId`；图中用外层 `AllocOutcome { ok, blockId, zoneId, decision }` 关联成功结果块，`tick/eventSeq` 若用于日志应由外层分配上下文携带。

## 3. 场景计划与实验产物逻辑 E-R 图

- 脚本：`generate_experiment_er.py`
- 图件：`paper/fig_experiment_dataflow_er.{svg,pdf,png}`
- 画布：15.0 × 18.97 cm
- 核心实体：`ScenarioPlan`、`InitialThreadSpec`、`SpawnPlanItem`、`PlannedBatch`、`DiskPhaseModifier`、`ExperimentJob`、`BatchResult`、`MetricsSnapshot`、`ExperimentRow`、`PhaseTracePoint`

建议图题：

> 图 x-x 场景计划、单局运行与实验结果派生关系

建议图注：

> 注：本系统无关系数据库持久化，本图为逻辑 E-R 视图，`[PK]` 表示逻辑标识键，`[FK]` 表示逻辑引用关联。`ScenarioPlan` 直接列出源码中的 `processes/initialThreads/spawnPlan/worldChannels/batchArrivalPlan/diskModifiers` 等数组。`SpawnPlanItem.arrivalSeq` 为逻辑到达键；`PlannedBatch` 不存在单值主键，其位置由所属数组下标与 `emitTick/pid/channelTag/allocSiteId` 复合确定，`items[]` 为同批分配项。`ExperimentJob` 的联合标识为 `groupId + scenarioId + seed + variantTag`。`BatchResult.fingerprint` 是 16 位运行指纹，`run_fingerprint` 是对应的下划线 CSV 列名；`MetricsSnapshot` 不持有指纹，使用真实的 `admissionRatePermille/meanStrandedBytes/strandedWastePermille` 等字段名。`ExperimentRow` 是对外 CSV 扁平行，列名与 CSV 一字不差；`phaseTrace` 的元素仅为 `{ tick, lifeClass, behaviorTag }`。各计划项中的 `pid [FK]` 均逻辑引用所属进程 PID（对应 `ScenarioPlan.processes[].pid`）；本图省略进程实体框以避免跨图连线交叉。

## 重新生成

```powershell
python .\03_成员_内存管理与寿命策略\docs\figures\generate_er_diagram.py
python .\03_成员_内存管理与寿命策略\docs\figures\generate_lifecycle_er.py
python .\03_成员_内存管理与寿命策略\docs\figures\generate_experiment_er.py
```

依赖：Python 3、matplotlib ≥ 3.7，以及本机已安装的 SimSun 与 Times New Roman 字体。
