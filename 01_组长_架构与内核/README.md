# SimOS 组长工作区（`01_组长_架构与内核`）

负责系统架构、公共接口契约、内核总装、确定性无头批处理、跨机一致性自检、边界隔离检查、质量门禁和 Electron 桌面启动与打包接入。

## 模块移交说明（按四人工作包划分）

按照仓库根《技术选型与四人分工.md》的工作包职责，属于另外三位成员职责的模块源码与专项测试**已从 01 移出**，放到各自对应的成员目录中，由各成员在自己的目录里继续阅读、调整和修改。各目录保留原工程相对路径作为**镜像路径**（例如 `03_成员_内存管理与寿命策略/src/core/memory/manager.ts` 对应合并后的 `src/core/memory/manager.ts`），方便日后直接合并回同一棵工程目录树。

> **编号与防重叠铁律（唯一现行口径）**：成员与工作包只使用 **`01`、`02`、`03`、`04`** 编号，**废止 A/B/C/D 成员代号**。旧设计稿中的 A（内核+调度+syscall+设备）、B（内存+跑批器）、C（策略+解释器+场景）、D（Electron 外壳+UI+打包）都不是现行某一个目录的等价物，切勿直接按字母找目录：
> - `kernel.ts` 总装、`types.ts` 契约、Electron 主进程/preload、打包与门禁归 **01**；`process/threads/scheduler/ult_dispatch/sync_ipc` 归 **02**（01 不管具体调度算法与锁表，02 不管主循环与契约合并）。
> - `memory/` 与 `policy/` **都归 03**（含 `memory/metrics.ts`、`tools/oracle_policy.ts`、`tools/g5_bridge.ts`）；`syscall.ts`、`devices.ts`（含页缓存 `pageCache` 索引与 IRQ1 请求侧）、`interpreter.ts`、`templates.ts`、`scenarios.ts`、`runtime/`、`src/ui/`、以及 `tools/run_experiments.ts` 等**跑批器/矩阵文件都归 04**（解释器与跑批器不再归旧 C/旧 B）。
> - 桌面外壳 `electron/`、根 `scripts/`、根构建/打包配置与图标归 **01**；`src/ui/` 前端三视图归 **04**，UI 在渲染进程直接实例化 `Kernel`（方案 §2.2），仅菜单动作、原生另存对话框与消息框走 preload/IPC。
> - `D1–D9` 只是工期天数、`A1–A5` 只是消融组；`a_scheduler.test.ts`（02）、`b_memory.test.ts` 与 `c_policy.test.ts`（03）只是历史测试文件名，归属以所在目录为准。旧字母逐模块换算表见根《技术选型与四人分工.md》。

### 各目录当前负责的文件（根壳层 + 四包模块工作区布局）

为使仓库根成为标准 Electron + Vite 工程（`npm start` 直启、`release/` 出包），01 的桌面壳层与工程脚本已放到**仓库根**（归属仍为 01），本目录保留 01 的核心模块源码、测试与文档：

- **仓库根（01 维护的壳层与工程入口）**：
  - Electron 主进程与 IPC 边界：`electron/main.cjs`、`electron/preload.cjs`
  - 门禁、自检与开发/打包脚本：`scripts/check_boundaries.mjs`、`verify.mjs`、`selfcheck.ts`、`dev-electron.mjs`、`dev_electron.py`、`merge_mirror.mjs`、`pack_desktop.mjs`、`generate_icons.mjs`
  - 构建与打包配置及资源：`vite.config.ts`、`tsconfig.json`、`index.html`、`electron-builder.yml`、`afterPack.cjs`、`assets/`、`packaging/`
  - 根配置收口：`package.json` / `package-lock.json`、`.gitignore`、`.dockerignore`、`Dockerfile*`、`docker-compose.yml`、`.github/`
- **`01_组长_架构与内核`（本目录，模块工作区）**：
  - 公共契约与总装：`src/core/types.ts`、`prng.ts`、`kernel.ts`
  - 无头批处理单局入口与确定性：`src/world/batch_entry.ts`、`batch_types.ts`、`fingerprint.ts`、`selfcheck.ts`
  - 集成与契约测试：`tests/integration/contract.test.ts`、`determinism.test.ts`、`boundary.test.mjs`、`packaging.test.mjs`、`experiment_and_wiring.test.ts`、`integration.test.ts`
  - 文档与审查工单：`docs/`、`README.md`
- **`02_成员_进程线程与调度`（6 个文件）**：
  - `src/core/process.ts`、`threads.ts`、`scheduler.ts`、`ult_dispatch.ts`、`sync_ipc.ts`
  - `tests/integration/a_scheduler.test.ts`
- **`03_成员_内存管理与寿命策略`**：
  - `src/core/memory.ts` 与 `src/core/memory/` 下全部文件（`manager/pool/zone/slab/pagetable/defrag/invariants/metrics/classic_replacement.ts` 等）
  - `src/core/policy.ts` 与 `src/core/policy/` 下 7 个文件（`engine/inferencer/lifecycle_monitor/preset_types/presets/profile_store/router.ts`）
  - 策略对照实验：`tools/oracle_policy.ts`、`tools/g5_bridge.ts`
  - 专项测试：`tests/integration/b_memory.test.ts`、`c_policy.test.ts`、`memory_runtime.test.ts`
- **`04_成员_设备世界与可视化`**：
  - 设备与系统调用：`src/core/devices.ts`、`syscall.ts` 及 `src/core/runtime/`（`natural_free/spawn_queue/world_bridge.ts`）
  - 解释器与场景：`src/world/interpreter.ts`、`templates.ts`、`scenarios.ts`、`planned_hold.ts`、`scenario_types.ts`
  - UI 前端：`src/ui/` 下全部文件（`main.ts`、`view1~3.ts`、`matrixCanvas.ts`、`charts.ts`、`native_api.ts`、`snapshot_adapter.ts`、`style.css`）
  - 实验矩阵与跑批输出：`tools/run_experiments.ts`、`batch_worker.ts`、`experiment_matrix.ts`、`scripts/run_experiments.ts`、`experiments/default_matrix.json`
  - 专项测试：`tests/integration/interpreter.test.ts`

### 成员修改与跨目录引用约定

1. 各成员只在**自己目录**内修改自己工作包的文件，路径保持上面的相对镜像结构不变，不要另建 `package.json`，也不要另改 `src/core/types.ts`（公共类型改动统一向组长提申请）。
2. **四个目录已补齐跨包相对 import，原地即可直接编译、测试与构建**：例如 01 的 `kernel.ts` 直接引用 `../../03_成员_内存管理与寿命策略/src/core/memory`，03 的 `policy/` 直接引用 `../../../../01_组长_架构与内核/src/core/types`，04 的 `view1~3.ts` 直接引用 01 的 `kernel.ts` 并在渲染进程内实例化 `Kernel`（方案 §2.2 架构；菜单动作、原生另存对话框与消息框才走 preload/IPC）。日常开发**不需要把文件互相拷贝合并**，直接在根目录运行 `npm run verify`（或 `node scripts/verify.mjs`）即可一次覆盖 01–04 全部源码与测试。
3. **不要手工把各成员目录覆盖拷贝回 01**：手工覆盖会制造重复源码副本。需要合并为方案 §9.2 单树时，统一由根 `scripts/merge_mirror.mjs`（或 `pack_desktop.mjs`）把根壳层与 01–04 的模块子目录合并到系统临时目录，自动归一跨包 import、HTML 与 Vite/TS 配置，全程不改动四个成员源码目录。
4. **跨组审查问题统一走工单**：01 已把审查发现的非 01 边界问题整理到 [docs/跨组整改工单-2026-12-28.md](docs/跨组整改工单-2026-12-28.md)（含方案依据、实测证据、建议补丁与验收标准），各负责人只改自己编号目录内文件后由 01 跑门禁合并。

当前已实测（无需合并、原地执行）：四步门禁全绿（边界 AST 覆盖 01–04 四包共 48 个 `src` 源文件、跨包 `tsc` 零报错、Vitest 12 个测试文件 **126/126** 通过、`vite build` 成功），方案 §12.1 点名 50 个测试用例精确同名覆盖率 **50/50**，跨机自检指纹固定为 `ec2273ec79bb3880` / `56c8071ae7d86ff6` / `9643c1083abae8d4`（三组种子 99/100/101 各 10000 tick；100/101 因 03 修复 §6.2 `+25` 聚簇加分死分支后基准已更新，独立多次运行完全一致）。注：本开发机当前 Node 为 `v22.23.4` 实测全绿，方案 §9.1 与 CI/Docker 正式标准环境为 **Node 24 LTS**（`engines.node >=24.0.0`），跨机验收请以 Node 24 或打包好的 `.exe` 为准。

---

## 目录约定（根壳层 + 四包模块工作区）

- 根 `electron/`：Electron 主进程 `main.cjs`、preload（01 维护）
- 根 `scripts/`：四包门禁、边界扫描、自检、开发启动、镜像合并与桌面打包脚本（01 维护）
- 根 `index.html`、`vite.config.ts`、`tsconfig.json`、`electron-builder.yml`、`afterPack.cjs`、`assets/`：前端入口、构建与桌面打包配置（01 维护）
- `01_.../src/core/`：内核总装 `kernel.ts` 与公共类型 `types.ts`、`prng.ts`（01）
- `02_.../src/core/`：进程/线程/调度/两级分发/同步原语（02）
- `03_.../src/core/memory/` 与 `policy/`、`03_.../tools/`：内存底座与寿命策略（03），`g5_bridge.ts` 与 `oracle_policy.ts`（03）
- `04_.../src/core/` 的 `syscall.ts`/`devices.ts`/`runtime/`：系统调用与设备世界（04）
- `04_.../src/world/`：解释器与场景生成（04）
- `04_.../src/ui/`：UI 三视图、矩阵画布与样式（04，被根 `index.html` 跨包引用）
- `04_.../tools/`、`04_.../scripts/run_experiments.ts` 与 `04_.../experiments/`：无头实验跑批器、worker、矩阵展开与 `default_matrix.json`（04）
- 各包的 `tests/`：跨包契约/边界/打包/集成测试（01）+ 调度（02）、内存与策略（03）、解释器（04）专项测试
- 根 `dist/`：Vite 生产构建输出（gitignored）；根 `release/`：electron-builder 正式交付包输出（gitignored）。**不设 `SimOS运行版` 目录或 `.bat` 启动脚本。**

---

## 根目录 `npm run` 与显式路径命令（两种均可用）

根 `package.json` 的 `main` 指向 `electron/main.cjs`，脚本直接调用根 `scripts/` 与 `vite.config.ts` / `tsconfig.json`。所有脚本内部路径均锚定脚本自身位置，**不依赖 `process.cwd()`**；依赖统一从仓库根 `node_modules` 解析。

---

## 从仓库根目录直接复制可跑的命令清单（PowerShell）

```powershell
# ① 一键门禁（边界检查 → tsc 类型检查 → vitest 测试 → vite 生产构建，任一失败立即非 0 退出）
node .\scripts\verify.mjs          # 或 npm run verify

# ② 边界与公平性 AST 检查（默认扫描 01–04 四个工作包目录；合并单树下自动回退扫描当前单树）
node .\scripts\check_boundaries.mjs   # 或 npm run check:boundary

# ③ TypeScript 严格类型检查（根 tsconfig 覆盖根 scripts 与四包，不产出文件）
npx tsc -p .\tsconfig.json --noEmit   # 或 npm run typecheck

# ④ 运行 01–04 四包全部集成/契约/边界/打包/专项测试（当前 12 文件 126 用例）
npm test

# ⑤ Vite 生产构建（根入口 HTML 引用 04 的 src/ui，输出到根 dist/）
npm run build
# 构建后直接以生产模式拉起桌面窗口（electron . 读取根 package.json 的 main 与 dist/index.html）：
# npx electron .

# ⑥ 跨机器一致性自检：stdout 严格输出 3 行 `seed=<n> fingerprint=<16hex>`（99/100/101 各 10000 tick）
npm run selfcheck

# ⑦ 无头实验跑批（04 跑批器）
npx tsx .\04_成员_设备世界与可视化\tools\run_experiments.ts --seeds 3   # 或 npm run exp -- --seeds 3

# ⑧ 本地 Electron 开发模式（先起 Vite 127.0.0.1:5173，就绪后拉起 Electron 窗口；关闭窗口自动清理 Vite）
npm start                            # 或 npm run electron:dev / node .\scripts\dev-electron.mjs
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

## 已落地的根 `package.json` 配置（标准根工程）

其他成员不要再各自修改根 `package.json`（后续变更统一由 01 收口）：

- `main`：`electron/main.cjs`
- `start` / `electron:dev`：`node scripts/dev-electron.mjs`（本地 Electron 桌面窗口开发模式）
- `dev`：根 `vite` 开发服务器（浏览器预览）；`build`：`vite build`（输出根 `dist/`）；`preview`：`vite preview`
- `verify`：`node scripts/verify.mjs`（四步门禁）
- `test`：`vitest run --root .` 加四个工作包的 `tests` 目录（当前 12 个测试文件 126 用例）
- `typecheck`：`tsc -p tsconfig.json --noEmit`
- `check:boundary` / `selfcheck`：调用根 `scripts/` 下对应脚本
- `exp`：`tsx 04_成员_设备世界与可视化/tools/run_experiments.ts`
- `pack` / `pack:win`：`node scripts/pack_desktop.mjs --win`（在临时目录合并根壳层与四包模块、跑边界/tsc/vite 门禁后由 electron-builder 在 `release/` 产出 **`SimOS-Portable-1.0.0.exe` + `SimOS-Setup-1.0.0.exe`** 与 `build-info.json`）
- `pack:mac`：`node scripts/pack_desktop.mjs --mac`（临时合并单树构建 + `afterPack.cjs` ad-hoc 签名，输出 `release/SimOS-1.0.0-arm64/x64.dmg` 与 `.zip` 并附 `macOS首次打开说明.txt`；需在 macOS 主机或云端 macos-latest runner 执行）
- `pack:portable`：`node scripts/pack_desktop.mjs --portable-only`（免 NSIS 快速模式，仍输出标准命名的 `release/SimOS-Portable-1.0.0.exe`）

### 统一打包脚本 `pack_desktop.mjs`（01 维护）

- **临时合并、不改源码**：`scripts/merge_mirror.mjs` 在系统临时目录复制根壳层（`electron/`、`scripts/`、`assets/` 等）并并入 01–04 的 `src/`、`tests/`、`tools/`、`experiments/`、`scripts/` 模块子目录；把跨包 `../01_...` 等 import 归一为单树相对路径，写入单树 `index.html`（`/src/ui/main.ts`）、单树 `vite.config.ts`（`@ui` → `src/ui`）、单树 `tsconfig.json` 与版本 `1.0.0` 的合并 `package.json`。
- **打包即过门禁**：在合并单树内依次运行边界 AST 检查 → `tsc --noEmit` → `vite build` → `electron-builder`（Windows 优先使用本地 `node_modules/electron/dist` 离线打包；mac 多架构交由 electron-builder 按架构解析）。
- **图标与签名**：根 `assets/icon.ico`（16–256 七尺寸）与 `assets/icon.png`（512×512）由 `scripts/generate_icons.mjs` 纯 Node 确定性生成，已接入 `electron/main.cjs` 与根 `electron-builder.yml`（版本固定 `1.0.0`、`appId: com.oslab.simos`）。
- **构建信息溯源**：每次打包在 `release/build-info.json` 记录版本、git commit、构建时间、构建模式与应用构建输入内容 SHA-256（`computeSourceDigest`）。软件分发只认 `release/` 下的 `.exe`（便携版或 NSIS 安装包），没有额外的运行版目录。
- **交付压缩包与云端发布**：
  - 本地生成 §10.1 总交付 zip：`node scripts/pack_desktop.mjs --win --zip`（或汇总 Win/Mac 产物到 `release/` 后执行 `node scripts/pack_desktop.mjs --zip-only`），产出 `release/SimOS-v1.0.0-桌面软件交付包.zip`（纯 Node ZIP 实现，带 UTF-8 文件名标志与 CRC32）。
  - CI：`.github/workflows/release.yml` 在推送 `v*` tag 或手动触发时，于 `windows-latest` 与 `macos-latest`（Node 24）跑 `npm run verify` 后分别 `pack:win` / `pack:mac`（mac 显式 `CSC_IDENTITY_AUTO_DISCOVERY: 'false'`），上传构建产物并在 tag 构建时自动发布到 GitHub Releases 并附总交付 zip。
  - Docker：根目录 `Dockerfile.experiments`、`Dockerfile.web`、`docker-compose.yml`、`.dockerignore` 已按四包合并单树结构适配（容器内 `/work` 与 `/app` 均为合并后单树；`check_boundaries` 在容器构建期真实扫描并跑 `tsc`）。默认 `docker compose run --rm experiments` 执行方案 §10.1 的 `--seeds 3` 冒烟并挂载 `./results:/work/results`，`docker compose up -d web` 映射 `8080:80`。镜像内国内源可设环境变量 `NPM_CONFIG_REGISTRY`（默认官方源，不写 `.npmrc`）。注意：**无头跑批 `tools/run_experiments.ts` 属于 04，若其 worker 缓存哈希问题（工单 X-04-01）尚未修复，跑批前请确认缓存未陈旧**。

---

## 自检、边界与假设诚实性说明

- **跨机自检**：桌面“帮助 → 跨机一致性自检”菜单（发送方案 §9.3 标准动作 `self-fingerprint`）与根 `scripts/selfcheck.ts` 共用 `01/src/world/selfcheck.ts` 的 `computeSelfcheckLines`，每 200 tick 通过 `setTimeout(0)` 让出主线程防止界面卡死，三次指纹固定为确定性纯函数结果。指纹算法按方案 §8.4 为双 32 位 FNV-1a（16 hex），非 SHA-256。
- **边界盲隔离**：`scripts/check_boundaries.mjs` 用 TypeScript AST 扫描 `src/core`、`src/ui`、`src/world`，禁止显式 `any`、`@ts-ignore`/`@ts-expect-error` 注释、`Math.random`/`Date.now`/`performance.now`；策略目录 `src/core/policy` 仅允许 import 同目录 `./...`（禁止 `./../` 借同目录前缀跳出）与 `../types`、`../prng`（含四包直连指向 01 `types/prng` 的规范路径），禁止引用未来真值字段；非 `tools/` 目录禁止以任何方式引用 `oracle_policy`。无参调用自动识别四包拆分布局（扫描 01–04 全部工作包）与合并单树布局（回退扫描脚本所在单树），且 0 文件时拒绝通过。
- **诚实结论**：H1~H4 均为可证伪研究假设，H-S1/H-S2 为冻结后从不调参的留出验证集，`summary.md` 按实测均值如实写支持/部分支持/未支持，绝不硬编赢。
