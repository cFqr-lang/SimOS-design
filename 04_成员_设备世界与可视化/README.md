# 成员 04 工作包说明文档：设备世界与可视化（SimOS v2.5.5）

本目录（`04_成员_设备世界与可视化/`）负责 SimOS 操作系统仿真平台的**设备与系统调用模拟、微指令解释器、实验场景构建、三大桌面可视化视图以及多线程实验批处理工具**。

> **集成与隔离约束**
> - UI 与世界层仅通过 `Kernel` 公开接口及只读快照（`Snapshot` / `MetricsSnapshot`）消费数据，不直接读写内核/内存管理器私有账本，也不在在线路径调用离线先知策略。
> - 代码严格遵守 AST 边界门禁：不使用 `any`、`@ts-ignore`、`@ts-expect-error`、`Math.random()`、`Date.now()`、`performance.now()`，保证跨机运行与回放的确定性。

---

## 一、目录结构与文件说明

### 1. 设备与运行时桥接（`src/core/`）
- `src/core/devices.ts`：磁盘与网络等外设状态机、中断请求（IRQ1/IRQ2）及 DMA 钉页延迟模拟。
- `src/core/syscall.ts`：系统调用分发、用户态/内核态切换统计及设备 I/O 阻塞触发。
- `src/core/runtime/world_bridge.ts`：世界事件与内核之间的单总线桥接及三元组调用键处理。
- `src/core/runtime/natural_free.ts`：基于 `plannedHoldTicks` 的自然释放调度队列。
- `src/core/runtime/spawn_queue.ts`：物理栈片不足时的线程派生重试队列。

### 2. 微指令与实验场景（`src/world/`）
- `src/world/interpreter.ts`：微指令（`MALLOC`、`FREE`、`IO_READ`、`TOUCH`、`LOCK`、`LOOP`、`YIELD`、`EXIT` 等）确定性解释执行器。
- `src/world/templates.ts`：7 类标准负载脚本模板（`wl_io_heavy`、`wl_net_session`、`wl_cpu_heavy`、`wl_interactive`、`wl_batch`、`wl_daemon`、`wl_realtime` 等）及各场景专用脚本。
- `src/world/scenarios.ts`：构建 `S1~S6`、`H-S1`、`H-S2` 与 `CUSTOM` 全部实验场景计划（`buildScenarioPlan`），支持可变仿真总时长（`durationTicks`）；已完成 S2/S5 负载标定（X-04-02）。
- `src/world/scenario_types.ts`：场景编号列表 `SCENARIO_IDS` 与相关类型定义。
- `src/world/planned_hold.ts`：纯函数计算每个分配项的计划持有节拍数 `plannedHoldTicks`。

### 3. 桌面端可视化界面（`src/ui/`）
- `src/ui/main.ts`：应用外壳、顶部导航（① 工作台 / ② 线程实验室 / ③ 策略对比）、跨机一致性异步分片自检弹窗及全局 Toast 提示。
- `src/ui/view1.ts`：**视图一（① 工作台）** 主控逻辑，协调左侧进程/线程树、64×64 物理页片矩阵、动态份额条、右侧主管决策流与生命周期推断、底部全局指标条与 CPU 核指示灯。
- `src/ui/custom_thread_spawn.ts`：工作台自定义添加进程/线程辅助逻辑（模型栈片估算、`spawnCustomThreads`、`spawnScenarioMatchedThreads` 按场景初始补齐）。
- `src/ui/matrixCanvas.ts`：64×64 物理页片矩阵 Canvas 渲染、缩放/平移、格子定位（`pfnAtCanvasPoint`）与三模式动态内存份额条（`ShareBarRenderer`）。
- `src/ui/view2.ts`：**视图二（② 线程实验室）**，演示 `KLT / ULT / LWP / FIBER` 三层映射、I/O 连带阻塞对比、16 流成本对比表及全形态负载画像矩阵。
- `src/ui/view3.ts`：**视图三（③ 策略对比）**，双内核同源对比视图、4 张 ECharts 高对比实时曲线、20 项指标对比明细表、策略分列筛选与 CSV 导出。
- `src/ui/compare_presets.ts`：视图三固有标准对比方案预设与自主微调可比性仲裁规则（`resolveCompareSelection`、`partitionView3PoliciesForScenario`）。
- `src/ui/charts.ts`：ECharts 按需引入封装与四色高对比调色盘配置。
- `src/ui/snapshot_adapter.ts`：快照数据与 UI 展示字段适配转换。
- `src/ui/native_api.ts`：DOM 操作辅助工具与 Electron 原生另存为/对话框桥接。
- `src/ui/style.css`：亮色现代主题样式表、弹窗布局与响应式网格。

### 4. 批处理实验与测试（`tools/`、`scripts/`、`experiments/`、`tests/`）
- `tools/run_experiments.ts` & `tools/batch_worker.ts` & `tools/experiment_matrix.ts`：基于 `worker_threads` 的多局并行实验跑批引擎与结果归档（已修复基于打包文本 SHA-256 的 worker 缓存哈希问题 X-04-01）。
- `scripts/run_experiments.ts`：CLI 跑批入口。
- `experiments/default_matrix.json`：默认实验矩阵配置文件。
- `tests/integration/`：04 模块专项集成测试，包含：
  - `custom_thread_spawn.test.ts`（自定义增删进程/线程、按场景初始补齐）
  - `interpreter.test.ts`（微指令解释器与负载特征）
  - `scenario_duration.test.ts`（可变仿真总时长 `buildScenarioPlan` 无碰撞测试）
  - `view3_policy_split.test.ts`（视图三对照/自研策略分列与不可比组合回退仲裁）
  - `worker_cache.test.ts`（实验 worker 打包缓存哈希一致性）

---

## 二、主要完成的功能与优化

1. **亮色清爽布局与弹窗化重构**
   - 采用浅色高可读主题，将主控栏精简为单行，二级参数、快进与在线激励收纳进弹窗。
   - 删除冗余运行条，将全局指标条下沉至工作台底部，并在右下角保留单行极窄 CPU 核占用指示灯。
   - **默认暂停启动**：打开程序后三大视图默认处于暂停状态（`tick = 0`），点击开始按钮后才推进仿真，便于先配置场景或观察初态。

2. **工作台场景联动与进程/线程自由增删**
   - **顶部快捷切场景**：无需打开设置弹窗即可直接在顶部下拉框切换 `S1~S6 / H-S1 / H-S2 / CUSTOM`。
   - **按场景初始自动补齐**：针对 `S2 / S4 / S5 / S6 / H-S1 / H-S2` 等原计划在 `tick > 0` 才派生工作线程的场景，切换后在 `tick = 0` 即自动补齐对应特征的初始进程与工作线程，避免左侧进程树初态空白。
   - **自定义添加**：点击顶部 **`+ 进程`** 可新建独立用户进程并配置初始线程；点击进程行内 **`+ 线程`** 可向该进程追加指定模型（`KLT / ULT / LWP / FIBER / KTHREAD`）、数量（1~64）与负载脚本，并实时预估物理栈片开销。
   - **一键删除**：所有非内核用户进程行头均提供 `×` 按钮可整进程终止回收；非 `PROCESS_MAIN` 且非设备驱动的 KSE 与所有 `ULT / FIBER` 行右侧均提供 `×` 按钮可单条删除。

3. **视图三策略对比专业化改造**
   - **左右分列**：左侧专注普通/传统对照算法（含教学基线后缀标注），右侧专注自研寿命感知方案（含离线先知后缀标注）。
   - **固有方案 + 自主微调仲裁**：提供标准实验一键预设；自主挑选出当前场景下无对比意义的策略组合时，弹窗内联提示原因并自动回退到对应固有对比方案。
   - **ECharts 按需引入与高对比曲线**：采用 `echarts/core` 按需加载减小打包体积，重点展示 Slab 整片归还次数、半满滞留页比例、时间平均滞留字节、主动合并搬移与 OOM 拒绝四组曲线，同时支持点击图例显隐及自定义仿真总时长。
   - **G3 配额模式消歧**：在 `G3_FQ` 模式下对公共池耗尽指标与空闲片说明做专属适配，避免与零预留公共池口径混淆。

---

## 三、使用指南

### 1. 启动与校验命令（在仓库根目录 `SimOS-design` 执行）
- **启动桌面客户端**：
  ```powershell
  npm start
  ```
- **开发模式启动（带 Vite 热重载）**：
  ```powershell
  node scripts/dev-electron.mjs
  ```
- **运行全量门禁（AST 边界扫描 + TypeScript 类型检查 + Vitest 全量测试 + Vite 构建）**：
  ```powershell
  npm run verify
  ```
- **运行跨机一致性自检**：
  ```powershell
  npm run selfcheck
  ```

### 2. 各视图操作说明

#### ① 工作台（View 1）
1. **选择场景与参数**：在顶部下拉框直接切换仿真场景（`S1~CUSTOM`），或点击 `⚙ 参数设置` 调整策略组（`G1~G4 / A1 / C1~C3`）、`K` 值、调度器（`RR / PRIORITY`）、核数与种子。
2. **自定义管理进程与线程**：
   - 点击左侧工具栏 **`+ 进程`** 新建独立用户进程；点击进程行右侧 **`+ 线程`** 向已有进程追加线程。
   - 点击进程或线程行右侧的 **`×`** 可立即终止并释放其占用的物理页片。
3. **控制仿真推进**：
   - 点击顶部 **`▶ 开始`** 连续运行（再次点击暂停），或使用 **`⏭ 单步 10`** 精确步进。
   - 点击 **`⚡ 快进与激励`** 可切换倍速（`0.5x~5x`）、异步快进到指定 tick、手动触发半满页合并腾空或在线注入短寿洪峰/磁盘高负载。
4. **观察内存与决策**：
   - 中央 **64×64 物理页片矩阵** 支持滚轮缩放、左键拖拽平移，悬停或点击任意格子可查看该 PFN 的块归属、槽位填充率、寿命档位与句柄列表。
   - 右侧标签页可在 **`① 主管决策流`** 与 **`② 生命周期推断`** 之间切换。

#### ② 线程实验室（View 2）
1. 在顶部选择线程模型（`KLT` / `ULT` / `LWP` / `FIBER`），点击 **`▶ 开始实验室`** 运行。
2. 点击 **`发起磁盘 I/O 阻塞`**，观察三层连线图与右侧 **BLOCKED / 连带停滞 UCB** 指标变化，对比不同线程模型在同步 I/O 阻塞下对兄弟执行流的影响。
3. 底部可切换查看 **16 执行流成本对比表** 与 **全形态负载画像矩阵**，点击 `⚙ 步进与参数` 可调整 `LWP` 载体数 `N` 或快进 600 tick。

#### ③ 策略对比（View 3）
1. 在顶部下拉框选择 **一键固有对比方案**，或点击 **`⚙ 自主微调`** 打开参数设置弹窗，分别指定左/右实例策略、对比场景、随机种子与仿真总时长（如 `20000` 或 `100000` tick）。
2. 点击 **`▶ 开始对比`**，同步运行左右两个相同负载的内核实例；可在下方切换 **实时对比曲线（4 图）**（支持点击图例显隐单条曲线）与 **指标对比明细表（20 项）**，或点击 **`导出 CSV`** 保存逐 tick 对比数据。
