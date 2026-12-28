# SimOS 组长工作区（`01_组长_架构与内核`）

负责系统架构、公共接口契约、内核总装、确定性无头批处理、跨机一致性自检、边界隔离检查、质量门禁和 Electron 桌面启动与打包接入。

## 模块移交说明（按四人工作包划分）

按照仓库根《技术选型与四人分工.md》的工作包职责，属于另外三位成员职责的模块源码与专项测试**已从 01 移出**，放到各自对应的成员目录中，由各成员在自己的目录里继续阅读、调整和修改。各目录保留原工程相对路径作为**镜像路径**（例如 `03_成员_内存管理与寿命策略/src/core/memory/manager.ts` 对应合并后的 `src/core/memory/manager.ts`），方便日后直接合并回同一棵工程目录树。

### 各目录当前负责的文件

- **`01_组长_架构与内核`（本目录，保留）**：
  - 公共契约与总装：`src/core/types.ts`、`prng.ts`、`kernel.ts`
  - Electron 主进程与 IPC 边界：`electron/main.cjs`、`electron/preload.cjs`
  - 无头批处理单局入口与确定性：`src/world/batch_entry.ts`、`batch_types.ts`、`fingerprint.ts`、`selfcheck.ts`
  - 门禁与启动脚本：`scripts/check_boundaries.mjs`、`dev-electron.mjs`、`dev_electron.py`、`selfcheck.ts`、`verify.mjs`
  - 集成与契约测试：`tests/integration/contract.test.ts`、`determinism.test.ts`、`boundary.test.mjs`、`experiment_and_wiring.test.ts`、`integration.test.ts`
  - 构建与最终打包配置：`package` 外层配置以外的 `vite.config.ts`、`tsconfig.json`、`index.html`、`electron-builder.yml`、`afterPack.cjs`、`.gitignore`、`.dockerignore`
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

### 成员修改与回收合并约定

1. 各成员只在**自己目录**内修改自己工作包的文件，路径保持上面的相对镜像结构不变，不要另建 `package.json`，也不要另改 `src/core/types.ts`（公共类型改动统一向组长提申请）。
2. 移交期间四个目录单独拆开**不能直接编译运行**，因为各模块之间通过相对路径互相 import（例如 `kernel.ts` 引用 `./memory`、`./scheduler` 等）。成员单独开发时如需本地编译调试，可临时把 01 的公共部分拷到自己目录调试，但**正式提交只提交自己工作包名下的文件**。
3. 各成员改完确认后，把各自目录的镜像文件合并回 01（或仓库根同一棵工程树）即可恢复完整可运行工程。合并回 01 后在仓库根 PowerShell 执行：

   ```powershell
   # 把 02 / 03 / 04 三个成员目录下的镜像子目录（src、tests、tools 等）覆盖合并回 01
   $target = '.\01_组长_架构与内核'
   foreach ($member in @('.\02_成员_进程线程与调度', '.\03_成员_内存管理与寿命策略', '.\04_成员_设备世界与可视化')) {
     Get-ChildItem -LiteralPath $member -Recurse -File | Where-Object { $_.Name -ne '.gitkeep' } | ForEach-Object {
       $rel = $_.FullName.Substring((Resolve-Path $member).Path.Length + 1)
       $dst = Join-Path $target $rel
       New-Item -ItemType Directory -Path (Split-Path $dst) -Force | Out-Null
       Copy-Item -LiteralPath $_.FullName -Destination $dst -Force
     }
   }

   # 合并回来后运行完整四步门禁与自检（即下方命令清单①~⑥）
   node .\01_组长_架构与内核\scripts\verify.mjs
   npx tsx .\01_组长_架构与内核\scripts\selfcheck.ts
   ```

   合回后即为移交前已验证的状态：四步门禁全绿（Vitest 10 文件 87/87 通过、边界 AST 与 `tsc` 零报错、`vite build` 成功），跨机自检指纹固定为 `ec2273ec79bb3880` / `88bd4037b245a1eb` / `bb5724e3b9ba5c07`。

---

## 目录约定（合并回 01 后的工程结构）

- `electron/` Electron 主进程 `main.cjs`、preload 和窗口生命周期（01 维护）
- `src/core/` 内核总装 `kernel.ts` 与公共类型 `types.ts`（01）+ 调度/线程/同步模块（02 合并进来）+ 内存与策略模块（03 合并进来）+ 设备与系统调用模块（04 合并进来）
- `src/world/` 无头批处理单局入口与自检共享实现（01）+ 解释器与场景生成（04 合并进来）
- `src/ui/` UI 三视图、矩阵画布与样式（由 04 合并进来）
- `tools/` 无头实验跑批器与 worker（由 04 合并进来）+ G5 桥与先知参考路由（由 03 合并进来）
- `experiments/` 冻结实验矩阵配置 `default_matrix.json`（由 04 维护与合并）
- `scripts/` 门禁/自检/开发启动脚本（01 维护）+ 跑批 CLI 包装 `run_experiments.ts`（由 04 合并进来）
- `tests/` 集成/契约/边界测试（01 维护）+ 调度、内存、策略、解释器专项测试（02/03/04 合并进来）

> 注意：下面“从仓库根目录直接复制可跑的命令清单”中的路径均以**合并回 01 后**的完整工程为准（例如 `tools/run_experiments.ts` 在合并前实际位于 `04_成员_设备世界与可视化/tools/run_experiments.ts`）。

---

## 为什么不用根目录 `npm run xxx`？

仓库根 `package.json` 的 `scripts` 与 `main` 是按方案 §9.5 写在**仓库根**的默认路径（如 `tools/run_experiments.ts`、`scripts/check_boundaries.mjs`、`electron/main.cjs`、`tsconfig.json`），而当前仓库真实代码位于子目录 `01_组长_架构与内核/` 内，根目录既没有 `tsconfig.json`、`index.html`，也没有 `scripts/`、`tools/` 目录；且项目约定**不在本组修改根 `package.json`**。

因此本目录所有验证与工具**不依赖根 `package.json` scripts**，直接从仓库根目录用 `npx` / `node` 显式指定 01 内路径运行即可；所有工具脚本内部输出与配置路径均用 `import.meta.url` 锚定 01 目录，**与 `process.cwd()` 无关**。依赖统一从仓库根 `node_modules`（Node 24、Electron 45、Vite 8、Vitest 5.1.2、TypeScript 5.9.3、tsx 4）解析。

---

## 从仓库根目录直接复制可跑的命令清单（PowerShell）

```powershell
# ① 一键门禁（边界检查 → tsc 类型检查 → vitest 测试 → vite 生产构建，任一失败立即非 0 退出）
node .\01_组长_架构与内核\scripts\verify.mjs

# ② 边界与公平性 AST 检查（在根目录或 01 目录执行都会自动扫描 01/src/core、src/ui、src/world）
node .\01_组长_架构与内核\scripts\check_boundaries.mjs
# 在 01 目录内也可以：
# node .\scripts\check_boundaries.mjs

# ③ TypeScript 严格类型检查（不产出文件）
npx tsc -p .\01_组长_架构与内核\tsconfig.json --noEmit

# ④ 运行全部集成/契约/边界盲测（或加 --run 之外的精确文件路径跑单个测试）
npx vitest run .\01_组长_架构与内核\tests

# ⑤ Vite 生产构建（输出到 01_组长_架构与内核/dist/）
npx vite build --config .\01_组长_架构与内核\vite.config.ts

# ⑥ 跨机器一致性自检：stdout 严格输出 3 行 `seed=<n> fingerprint=<16hex>`（99/100/101 各 10000 tick）
npx tsx .\01_组长_架构与内核\scripts\selfcheck.ts

# ⑦ 无头实验跑批：提交前快速冒烟（3 种子 × 77 = 231 局；默认 T=20000 tick）
npx tsx .\01_组长_架构与内核\tools\run_experiments.ts --seeds 3

# ⑦b 单种子完整矩阵冒烟（77 局，输出到默认 01_组长_架构与内核/results/）
npx tsx .\01_组长_架构与内核\tools\run_experiments.ts --seeds 1

# ⑦c 正式全量：不带 --seeds，自动先跑 S1/S2/S5 校准折算 20000 tick 单局均值（§13.2）：
#     单局均值 ≤5s → 30 种子 / 2310 局；>5s → 自动降为 20 种子 / 1540 局并在 summary.md 显著声明。
npx tsx .\01_组长_架构与内核\tools\run_experiments.ts

# ⑦d 旧包装入口同样可用（薄 CLI 转调 tools/run_experiments.ts）
npx tsx .\01_组长_架构与内核\scripts\run_experiments.ts --seeds 3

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
| `--out-dir <dir>` | 输出根目录 | `01_组长_架构与内核/results`（脚本目录锚定，非 cwd） |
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

## 需要根 `package.json` 维护者合并的片段（本组不直接改根文件）

若由根维护者统一合并，可将根 `package.json` 的 `"main"` 与 `"scripts"` 替换/合并为以下片段（Windows 上 `package.json` scripts 由 cmd.exe 执行，`&&` 合法；PowerShell 交互式命令行请换行或用分号分隔）：

```json
{
  "main": "01_组长_架构与内核/electron/main.cjs",
  "scripts": {
    "dev": "vite --config 01_组长_架构与内核/vite.config.ts",
    "build": "vite build --config 01_组长_架构与内核/vite.config.ts",
    "typecheck": "tsc -p 01_组长_架构与内核/tsconfig.json --noEmit",
    "test": "vitest run 01_组长_架构与内核/tests",
    "check:boundary": "node 01_组长_架构与内核/scripts/check_boundaries.mjs",
    "selfcheck": "tsx 01_组长_架构与内核/scripts/selfcheck.ts",
    "exp": "tsx 01_组长_架构与内核/tools/run_experiments.ts",
    "electron:dev": "node 01_组长_架构与内核/scripts/dev-electron.mjs",
    "verify": "node 01_组长_架构与内核/scripts/verify.mjs",
    "pack:win": "npm run build && electron-builder --win",
    "pack:mac": "npm run build && electron-builder --mac"
  }
}
```

> 打包补充说明：若根维护者用 `electron-builder` 从仓库根打包，还需在 electron-builder 配置里把 `files`/`extraMetadata.main` 或 `directories.app` 指向 `01_组长_架构与内核` 的 `dist/` 与 `electron/`，确保包内 `main.cjs` 的 `../dist/index.html` 相对路径成立。

---

## 自检、边界与假设诚实性说明

- **跨机自检**：桌面“帮助 → 跨机一致性自检”菜单与 `scripts/selfcheck.ts` 共用 `src/world/selfcheck.ts` 的 `computeSelfcheckLines`，每 200 tick 通过 `setTimeout(0)` 让出主线程防止界面卡死，三次指纹固定为确定性纯函数结果。
- **边界盲隔离**：`scripts/check_boundaries.mjs` 用 TypeScript AST 扫描 `src/core`、`src/ui`、`src/world`，禁止显式 `any`、`@ts-ignore`/`@ts-expect-error` 注释、`Math.random`/`Date.now`/`performance.now`；策略目录 `src/core/policy` 仅允许 import `./...`、`../types`、`../prng`，禁止引用未来真值字段；非 `tools/` 目录禁止以任何方式引用 `oracle_policy`。
- **诚实结论**：H1~H4 均为可证伪研究假设，H-S1/H-S2 为冻结后从不调参的留出验证集，`summary.md` 按实测均值如实写支持/部分支持/未支持，绝不硬编赢。
