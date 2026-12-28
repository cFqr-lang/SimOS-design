# SimOS 组长工作区（`01_组长_架构与内核`）

负责系统架构、公共接口契约、内核总装、确定性无头批处理、跨机一致性自检、边界隔离检查、质量门禁和 Electron 桌面启动与打包接入。

## 模块移交说明（按四人工作包划分）

按照仓库根《技术选型与四人分工.md》的工作包职责，属于另外三位成员职责的模块源码与专项测试**已从 01 移出**，放到各自对应的成员目录中，由各成员在自己的目录里继续阅读、调整和修改。各目录保留原工程相对路径作为**镜像路径**（例如 `03_成员_内存管理与寿命策略/src/core/memory/manager.ts` 对应合并后的 `src/core/memory/manager.ts`），方便日后直接合并回同一棵工程目录树。

> **编号与防重叠铁律（唯一现行口径）**：成员与工作包只使用 **`01`、`02`、`03`、`04`** 编号，**废止 A/B/C/D 成员代号**。旧设计稿中的 A（内核+调度+syscall+设备）、B（内存+跑批器）、C（策略+解释器+场景）、D（Electron 外壳+UI+打包）都不是现行某一个目录的等价物，切勿直接按字母找目录：
> - `kernel.ts` 总装、`types.ts` 契约、Electron 主进程/preload、打包与门禁归 **01**；`process/threads/scheduler/ult_dispatch/sync_ipc` 归 **02**（01 不管具体调度算法与锁表，02 不管主循环与契约合并）。
> - `memory/` 与 `policy/` **都归 03**（含 `memory/metrics.ts`、`tools/oracle_policy.ts`、`tools/g5_bridge.ts`）；`syscall.ts`、`devices.ts`（含页缓存 `pageCache` 索引与 IRQ1 请求侧）、`interpreter.ts`、`templates.ts`、`scenarios.ts`、`runtime/`、`src/ui/`、以及 `tools/run_experiments.ts` 等**跑批器/矩阵文件都归 04**（解释器与跑批器不再归旧 C/旧 B）。
> - `electron/` 外壳与打包配置归 **01**，`src/ui/` 前端三视图归 **04**，UI 通过 preload/IPC 取快照，不直接实例化 `Kernel`。
> - `D1–D9` 只是工期天数、`A1–A5` 只是消融组；`a_scheduler.test.ts`（02）、`b_memory.test.ts` 与 `c_policy.test.ts`（03）只是历史测试文件名，归属以所在目录为准。旧字母逐模块换算表见根《技术选型与四人分工.md》。

### 各目录当前负责的文件

- **`01_组长_架构与内核`（本目录，保留）**：
  - 公共契约与总装：`src/core/types.ts`、`prng.ts`、`kernel.ts`
  - Electron 主进程与 IPC 边界：`electron/main.cjs`、`electron/preload.cjs`
  - 无头批处理单局入口与确定性：`src/world/batch_entry.ts`、`batch_types.ts`、`fingerprint.ts`、`selfcheck.ts`
  - 门禁与启动脚本：`scripts/check_boundaries.mjs`、`dev-electron.mjs`、`dev_electron.py`、`selfcheck.ts`、`verify.mjs`
  - 集成与契约测试：`tests/integration/contract.test.ts`、`determinism.test.ts`、`boundary.test.mjs`、`experiment_and_wiring.test.ts`、`integration.test.ts`
  - 构建与最终打包配置：`vite.config.ts`、`tsconfig.json`、`index.html`、`electron-builder.yml`、`afterPack.cjs`、`.gitignore`、`.dockerignore`（根 `package.json`/`package-lock.json` 同样归 01 收口）
- **`02_成员_进程线程与调度`（6 个文件）**：
  - `src/core/process.ts`、`threads.ts`、`scheduler.ts`、`ult_dispatch.ts`、`sync_ipc.ts`
  - `tests/integration/a_scheduler.test.ts`
- **`03_成员_内存管理与寿命策略`（22 个文件）**：
  - `src/core/memory.ts` 与 `src/core/memory/` 下 8 个文件（`manager/pool/zone/slab/pagetable/defrag/invariants/metrics.ts`）
  - `src/core/policy.ts` 与 `src/core/policy/` 下 7 个文件（`engine/inferencer/lifecycle_monitor/preset_types/presets/profile_store/router.ts`）
  - 策略对照实验：`tools/oracle_policy.ts`、`tools/g5_bridge.ts`
  - 专项测试：`tests/integration/b_memory.test.ts`、`c_policy.test.ts`、`memory_runtime.test.ts`
- **`04_成员_设备世界与可视化`（25 个文件）**：
  - 设备与系统调用：`src/core/devices.ts`、`syscall.ts` 及 `src/core/runtime/`（`natural_free/spawn_queue/world_bridge.ts`）
  - 解释器与场景：`src/world/interpreter.ts`、`templates.ts`、`scenarios.ts`、`planned_hold.ts`、`scenario_types.ts`
  - UI 前端：`src/ui/` 下全部 9 个文件（`main.ts`、`view1~3.ts`、`matrixCanvas.ts`、`charts.ts`、`native_api.ts`、`snapshot_adapter.ts`、`style.css`）
  - 实验矩阵与跑批输出：`tools/run_experiments.ts`、`batch_worker.ts`、`experiment_matrix.ts`、`scripts/run_experiments.ts`、`experiments/default_matrix.json`
  - 专项测试：`tests/integration/interpreter.test.ts`

### 成员修改与跨目录引用约定

1. 各成员只在**自己目录**内修改自己工作包的文件，路径保持上面的相对镜像结构不变，不要另建 `package.json`，也不要另改 `src/core/types.ts`（公共类型改动统一向组长提申请）。
2. **四个目录已补齐跨包相对 import，原地即可直接编译、测试与构建**：例如 01 的 `kernel.ts` 直接引用 `../../03_成员_内存管理与寿命策略/src/core/memory`，03 的 `policy/` 直接引用 `../../../../01_组长_架构与内核/src/core/types`，04 的 `main.ts` 直接引用 01 的 `kernel.ts`。日常开发**不需要把文件互相拷贝合并**，直接运行 `verify.mjs`（或根目录 `npm run verify`）即可一次覆盖 01–04 全部源码与测试。
3. **不要手工把 02/03/04 覆盖拷贝回 01**：手工覆盖会在 01 内制造重复源码副本，且源码里的跨包路径在合并后需要换算。需要临时合并成单树时，直接运行独立打包脚本 `node SimOS运行版/rebuild.mjs`，它会在系统临时目录内自动完成镜像合并、跨包 import 归一化、`tsc`、`vite` 与便携 `.exe` 打包，全程不改动四个源码目录。

当前已实测（无需合并、原地执行）：四步门禁全绿（边界 AST 覆盖 01–04 四包、跨包 `tsc` 零报错、Vitest 10 文件 99/99 通过、`vite build` 成功），跨机自检指纹固定为 `ec2273ec79bb3880` / `88bd4037b245a1eb` / `bb5724e3b9ba5c07`，独立运行版打包脚本亦可正常产出 `SimOS运行版/SimOS.exe`。

---

## 目录约定（当前四包直连原地结构）

- `01_.../electron/`：Electron 主进程 `main.cjs`、preload（01 维护）
- `01_.../src/core/`：内核总装 `kernel.ts` 与公共类型 `types.ts`、`prng.ts`（01）
- `02_.../src/core/`：进程/线程/调度/两级分发/同步原语（02）
- `03_.../src/core/memory/` 与 `policy/`、`03_.../tools/`：内存底座与寿命策略（03），`g5_bridge.ts` 与 `oracle_policy.ts`（03）
- `04_.../src/core/` 的 `syscall.ts`/`devices.ts`/`runtime/`：系统调用与设备世界（04）
- `04_.../src/world/`：解释器与场景生成（04）
- `04_.../src/ui/`：UI 三视图、矩阵画布与样式（04，被 01 的 `index.html` 跨包引用）
- `04_.../tools/` 与 `04_.../experiments/`：无头实验跑批器、worker、矩阵展开与 `default_matrix.json`（04）
- `01_.../scripts/`：四包门禁、边界扫描、自检与开发启动脚本（01）
- 各包的 `tests/`：跨包契约/边界/集成测试（01）+ 调度（02）、内存与策略（03）、解释器（04）专项测试

---

## 根目录 `npm run` 与显式路径命令（两种均可用）

根 `package.json` 的 `main` 与 `scripts` 已按**四包直连原地结构**配置好（`main` 指向 `01_组长_架构与内核/electron/main.cjs`，各脚本指向 01/04 的真实文件），可直接在仓库根执行 `npm run verify`、`npm test`、`npm run typecheck`、`npm run build`、`npm run exp` 等。各脚本内部路径均用 `import.meta.url` 或配置文件位置锚定，**不依赖 `process.cwd()`**。依赖统一从仓库根 `node_modules` 解析。

---

## 从仓库根目录直接复制可跑的命令清单（PowerShell）

```powershell
# ① 一键门禁（边界检查 → tsc 类型检查 → vitest 测试 → vite 生产构建，任一失败立即非 0 退出）
node .\01_组长_架构与内核\scripts\verify.mjs

# ② 边界与公平性 AST 检查（默认无参自动扫描 01–04 四个工作包目录；传具体路径则只扫该单根）
node .\01_组长_架构与内核\scripts\check_boundaries.mjs
# 也可以用根 package.json 脚本：
# npm run check:boundary

# ③ TypeScript 严格类型检查（跨四包全量，不产出文件）
npx tsc -p .\01_组长_架构与内核\tsconfig.json --noEmit

# ④ 运行 01–04 四包全部集成/契约/边界/专项测试（99 个用例）
npx vitest run --root . .\01_组长_架构与内核\tests .\02_成员_进程线程与调度\tests .\03_成员_内存管理与寿命策略\tests .\04_成员_设备世界与可视化\tests

# ⑤ Vite 生产构建（跨包直接引用 04 的 src/ui，输出到 01_组长_架构与内核/dist/）
npx vite build --config .\01_组长_架构与内核\vite.config.ts

# ⑥ 跨机器一致性自检：stdout 严格输出 3 行 `seed=<n> fingerprint=<16hex>`（99/100/101 各 10000 tick）
npx tsx .\01_组长_架构与内核\scripts\selfcheck.ts

# ⑦ 无头实验跑批：提交前快速冒烟（3 种子 × 77 = 231 局；默认 T=20000 tick；跑批器现位于 04）
npx tsx .\04_成员_设备世界与可视化\tools\run_experiments.ts --seeds 3

# ⑦b 单种子完整矩阵冒烟（77 局，输出到默认 04_成员_设备世界与可视化/results/）
npx tsx .\04_成员_设备世界与可视化\tools\run_experiments.ts --seeds 1

# ⑦c 正式全量：不带 --seeds，自动先跑 S1/S2/S5 校准折算 20000 tick 单局均值（§13.2）：
#     单局均值 ≤5s → 30 种子 / 2310 局；>5s → 自动降为 20 种子 / 1540 局并在 summary.md 显著声明。
npx tsx .\04_成员_设备世界与可视化\tools\run_experiments.ts

# ⑧ 本地 Electron 开发模式（先起 Vite 127.0.0.1:5173，就绪后拉起 Electron 窗口；关闭窗口自动清理 Vite）
node .\01_组长_架构与内核\scripts\dev-electron.mjs
```

> 说明：`.mjs` 脚本用 `node` 直接执行；`.ts` 脚本用 `npx tsx` 执行。`dev-electron.mjs` 只应在本机有桌面会话时手动运行，不要在 CI 跑批或 vitest 中启动 GUI。

### `run_experiments.ts` CLI 参数与输出

| 参数 | 含义 | 默认值 |
| --- | --- | --- |
| （不带 `--seeds`） | 先实跑 S1/S2/S5 各 5000 tick 测均值并折算 20000 tick 单局耗时；≤5s 用 30 种子（2310 局），>5s 用 20 种子（1540 局） | 自动校准决策 |
| `--seeds N` | 跑前 N 个正式种子 `2026001..2026000+N`（如 `--seeds 3` = 231 局，`--seeds 1` = 77 局） | 无（走校准） |
| `--seeds-list 1,2` | 显式指定种子数值列表 | 无 |
| `--workers W` | `worker_threads` 并发数 | `min(8, max(1, os.cpus().length - 1))` |
| `--ticks T` | 单局模拟 tick 数 | `20000` |
| `--out-dir <dir>` | 输出根目录 | `04_成员_设备世界与可视化/results`（脚本目录锚定，非 cwd） |
| `--scenarios S1,S2` / `--groups G4_OURS,G1_FF` / `--no-g5` | 分片/调试用筛选（筛选运行会在报告中显著标注非全量） | 不筛选 |

输出文件（全部在 `--out-dir` 内）：

- `raw_runs.csv`：UTF-8 **带 BOM**（Excel 直接打开不乱码），列固定为 `groupId,scenarioId,seed,variantTag,kConfig,schedulerAlgorithm,run_fingerprint,durationTicks` 及 `MetricsSnapshot` 其余 40 项指标（合计 7 标识列 + 41 数值指标字段）；行严格按 `(groupId, scenarioId, seed)`（`variantTag` 兜底）字典序排序并断言无重复排序键。
- `summary.csv`：按 `(groupId, scenarioId, variantTag)` 聚合的均值 ± 样本标准差表。
- `summary.md`：中文报告（模式声明、总耗时与单局均值、主对比、留出集、消融含 A1 在 S6 `-1` 不翻转对比、K=2/3/5、G5 先知意图档参考非理论上界声明、T1/T2/T3 全形态表、H1~H4 可证伪结论）。
- `figures/capacity_lines.svg` 与 `figures/lifetime_lines.svg`：纯 TS 生成矢量图，可直接插入 PPT。

其它矩阵约定：

- **worker 并行实现**：主线程在运行时把 `tools/batch_worker.ts` 用 `esbuild` 打包为带内容哈希的 CJS `.cjs` 写到 `os.tmpdir()`（不污染源码目录、无时间戳、幂等复用），再以 `new Worker(bundlePath, { workerData })` 启动；每个 worker 内独立 `new Kernel` 零共享，结束后 `terminate()` 清理全部句柄。
- **G5_ORACLE 隔离**：`oracle_policy.ts` 只被 `tools/` 引用；worker 内部为 `G5_ORACLE` 任务构造 `decideAllocationOverride` 闭包（通过第 4 参 `queryCurrentOrdinals` 查序号三元组，再用 `getPlannedHoldRange` 冻结区间中点映射 `FAST/NORMAL/SLOW`），绝不传入 `src/`。
- **组名与唯一键**：K 敏感补跑使用 `groupId` 为 `G4_K2` / `G4_K5`（内部映射为 `policyGroup='G4_OURS'` + `kConfig=2/5`）；T1/T2/T3 同一 `scenarioId`（`'T1'`/`'T2'`/`'T3'`）下有多个变体，为保证 `(groupId, scenarioId, seed)` 三元组全局唯一，其 `groupId` 采用 `G4_OURS__<变体>` 后缀形式（如 `G4_OURS__KLT`、`G4_OURS__N2`），内核构造时会自动剥离 `__` 后缀还原为 `G4_OURS`，原始变体名同时写入 `variantTag`（如 `KLT`、`PRIORITY`、`N=2`）。

---

## 已落地的根 `package.json` 配置（四包直连原地生效）

根 `package.json` 的 `"main"` 与 `"scripts"` **已经按四包直连原地结构写入生效**，其他成员不要再各自修改根 `package.json`（后续变更统一由 01 收口）：

- `main`：`01_组长_架构与内核/electron/main.cjs`
- `verify`：`node 01_组长_架构与内核/scripts/verify.mjs`
- `test`：`vitest run --root .` 加四个工作包的 `tests` 目录（共 10 个测试文件）
- `typecheck`：`tsc -p 01_组长_架构与内核/tsconfig.json --noEmit`（include 覆盖四包源码、tools 与测试）
- `build` / `dev`：使用 `01_组长_架构与内核/vite.config.ts`（其入口 HTML 已跨包指向 04 的 `src/ui/main.ts`）
- `check:boundary` / `selfcheck`：调用 `01/scripts/` 下对应脚本
- `exp`：`tsx 04_成员_设备世界与可视化/tools/run_experiments.ts`
- `pack:win`：`node SimOS运行版/rebuild.mjs`（临时目录合并四包并归一跨包 import，打包出 `SimOS运行版/SimOS.exe`）

---

## 自检、边界与假设诚实性说明

- **跨机自检**：桌面“帮助 → 跨机一致性自检”菜单与 `scripts/selfcheck.ts` 共用 `src/world/selfcheck.ts` 的 `computeSelfcheckLines`，每 200 tick 通过 `setTimeout(0)` 让出主线程防止界面卡死，三次指纹固定为确定性纯函数结果。
- **边界盲隔离**：`scripts/check_boundaries.mjs` 用 TypeScript AST 扫描 `src/core`、`src/ui`、`src/world`，禁止显式 `any`、`@ts-ignore`/`@ts-expect-error` 注释、`Math.random`/`Date.now`/`performance.now`；策略目录 `src/core/policy` 仅允许 import `./...`、`../types`、`../prng`，禁止引用未来真值字段；非 `tools/` 目录禁止以任何方式引用 `oracle_policy`。
- **诚实结论**：H1~H4 均为可证伪研究假设，H-S1/H-S2 为冻结后从不调参的留出验证集，`summary.md` 按实测均值如实写支持/部分支持/未支持，绝不硬编赢。
