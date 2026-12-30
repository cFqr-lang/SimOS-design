# SimOS — 可视化操作系统仿真平台

SimOS 是基于 **Electron + TypeScript + Vite** 的可视化交互式操作系统仿真软件：模拟进程/线程全形态（KTHREAD / KLT / ULT / LWP / Fiber）、多核两级调度、互斥锁/信号量/共享队列、标准 `vpn→pfn` 页式 MMU、虚拟磁盘/网络与 IRQ1/IRQ2/DMA 钉页，以及**零预留公共页片池 + 寿命标签区 + 在线寿命推断选区 + 半满页合并腾空**。

- [详细设计方案 v2.5.5（types.ts 契约基线）](SimOS模拟操作系统详细设计方案-v2.5-最优定稿.md)
- [技术选型与四人分工](技术选型与四人分工.md)
- [组长模块说明与开发/打包手册](01_组长_架构与内核/README.md)
- [跨组审查整改工单（2026-12-28，01 签发）](01_组长_架构与内核/docs/跨组整改工单-2026-12-28.md)

## 直接安装软件（组员首选，无需 Node、无需打包）

仓库内已附带官方 **NSIS 安装程序**（带安装向导、可选安装目录、桌面快捷方式、支持系统卸载）：

1. 用 `git clone` 或 `git pull` 拉取完整仓库；
2. 打开仓库根目录下的 **`安装程序/`** 文件夹；
3. 双击 **`安装SimOS.bat`**：脚本会自动把目录内的 `.part1~.part3` 分片合并还原成原版安装程序（SHA-256 校验一致）并自动弹出 SimOS 安装向导。
4. 若出现 Windows SmartScreen 蓝色提示（未签名安装包的正常提示），点 **「更多信息」→「仍要运行」** 即可继续安装。

> 分片原因：安装程序约 116 MB，超过 GitHub 单文件 100 MiB 限制，故以 40 MiB 分片随仓库分发，不依赖 Git LFS。以后源码更新重新发安装包时，维护者在根目录执行 `npm run pack:win && npm run bundle:installer` 后提交推送即可刷新。

## 快速开始（在仓库根目录执行，开发/源码运行）

环境要求：**Node.js 24 LTS**（正式 CI / Docker / 跨机验收标准，见 `package.json` `engines`），依赖统一用 `npm ci` 安装，不提交根 `.npmrc`。

```bash
npm ci                    # 1. 安装锁定依赖

npm start                 # 2. 开发模式运行桌面软件（拉起 Vite + Electron 窗口，等价 npm run electron:dev）
npm run verify            # 3. 四步质量门禁：边界 AST → 全量 tsc → Vitest → Vite 生产构建

npm run pack:win          # 4. 打包正式 Windows 桌面软件（产物统一在 release/）
```

运行已打包好的软件（**无需进入任何特殊启动目录**）：

- 免安装版：双击 **`release/SimOS-Portable-1.0.0.exe`**（可拷贝到未装 Node 的 Win10/11 电脑直接双击运行）。
- 安装版：运行 **`release/SimOS-Setup-1.0.0.exe`**（可选安装目录并创建桌面快捷方式）。

其他常用命令：

```bash
npm run dev               # 浏览器模式 Vite 开发服务器（http://127.0.0.1:5173）
npm run build             # 前端生产构建到根 dist/；随后可用 npx electron . 运行生产界面
npm test                  # 01–04 全部单元/集成/契约/边界测试
npm run typecheck         # 全量 TypeScript 类型检查
npm run check:boundary    # 公平性/边界 AST 扫描（自动适配四包与合并单树布局）
npm run selfcheck         # 跨机自检，输出 3 行 seed=.. fingerprint=..
npm run exp -- --seeds 1  # 无头实验冒烟（77 局；不带 --seeds 走校准自动选种子规模）

npm run pack:portable     # 仅打单文件便携包 release/SimOS-Portable-1.0.0.exe（不打 NSIS，较快）
node scripts/pack_desktop.mjs --win --zip   # 打正式双包并生成 release/SimOS-v1.0.0-桌面软件交付包.zip
npm run pack:mac          # macOS 打包（需在 macOS 主机或 macos-latest CI runner）

# Docker 辅助环境（加分项）
docker compose run --rm experiments          # 默认 3 种子冒烟，结果挂载回 ./results/
docker compose up -d web                     # http://localhost:8080 辅助网页预览
```

## 工程目录结构（标准 Electron 根工程 + 4 个成员模块工作区）

仓库根是一棵标准的 Electron + Vite + TypeScript 工程：桌面壳、工程脚本、入口 HTML 和构建配置都在根目录；四个成员文件夹保留各自的 `src/`、`tests/`（及 `tools/`、`experiments/`）模块源码，跨包相对 import 原地直接编译测试，**无需手工互相拷贝，也没有 bat 脚本启动目录**。打包或需要单树环境时，`scripts/merge_mirror.mjs` 会在系统临时目录或 Docker 内自动合并为方案 §9.2 的单棵工程树，绝不改动四个成员目录的源码。

```text
OS课设/
├── electron/                       # Electron 主进程与 preload（main.cjs / preload.cjs，01）
├── scripts/                        # 统一工程脚本：verify / check_boundaries / dev-electron / selfcheck /
│                                   #   merge_mirror / pack_desktop / generate_icons（01）
├── assets/                         # 应用图标 icon.ico / icon.png（01）
├── packaging/                      # macOS首次打开说明.txt 等随包说明（01）
├── index.html                      # 根 Vite 入口 HTML（引用 04/src/ui/main.ts，01 壳）
├── vite.config.ts                  # 根 Vite 配置（输出根 dist/，01）
├── tsconfig.json                   # 根 TypeScript 配置（覆盖根 scripts 与四包 src/tests/tools，01）
├── electron-builder.yml            # electron-builder 配置（版本 1.0.0、release/ 输出、图标，01）
├── afterPack.cjs                   # macOS ad-hoc 签名钩子（01）
├── package.json / package-lock.json# 根依赖与 npm 命令收口（main: electron/main.cjs，01）
├── Dockerfile* / docker-compose.yml / .dockerignore / .github/   # Docker 与云端发布 CI（01）
├── README.md / 设计方案.md / 技术选型与四人分工.md
│
├── 01_组长_架构与内核/              # 01 模块工作区：src/core（types/prng/kernel）、src/world（batch_*/fingerprint/selfcheck）、
│   │                             #   tests/、docs/、README.md（Electron 壳与脚本已上移至仓库根，仍归 01 维护）
├── 02_成员_进程线程与调度/          # 02 模块工作区：src/core（process/threads/scheduler/ult_dispatch/sync_ipc）、tests/
├── 03_成员_内存管理与寿命策略/      # 03 模块工作区：src/core/memory*/policy*、tools/（oracle_policy、g5_bridge）、tests/
├── 04_成员_设备世界与可视化/        # 04 模块工作区：syscall/devices/runtime、world（解释器/场景）、src/ui/、
│                                 #   tools/（跑批器）、scripts/run_experiments.ts、experiments/、tests/
│
├── dist/                           # npm run build / npm run verify 生成的前端构建产物（gitignored）
└── release/                        # npm run pack:* 生成的正式安装包/便携包与交付 zip（gitignored）
```

## 成员编号与所有权（唯一编号 01–04，废止 A/B/C/D 成员代号）

| 编号 | 目录 / 根目录范围 | 主责范围 |
| --- | --- | --- |
| **01**（组长） | 根 `electron/`、`scripts/`（除 `run_experiments` 外的 01 脚本）、`assets/`、构建/打包/Docker/CI 配置、`package.json` + `01_组长_架构与内核/src` | `types.ts` 公共契约、`prng.ts`、`kernel.ts` 总装、`batch_entry.ts` 等无头与指纹自检；Electron 主进程/preload、打包、门禁脚本收口 |
| **02** | `02_成员_进程线程与调度` | `process.ts`、`threads.ts`、`scheduler.ts`、`ult_dispatch.ts`、`sync_ipc.ts` 与调度专项测试 |
| **03** | `03_成员_内存管理与寿命策略` | `memory.ts`/`memory/`、`policy.ts`/`policy/`、`tools/oracle_policy.ts`/`g5_bridge.ts` 与内存/策略专项测试 |
| **04** | `04_成员_设备世界与可视化` | `syscall.ts`、`devices.ts`、`runtime/`、解释器与场景模板、`src/ui/` 三视图、跑批器 `tools/` 与 `default_matrix.json` |

- **UI 与内核运行关系**：按方案 §2.2，内核在 Electron **渲染进程内直接运行**（`src/ui/view1~3.ts` 实例化 `Kernel`）；preload/IPC 只负责原生菜单动作（`onMenuAction`）、原生另存文件对话框（`saveTextFile`）与原生消息框（`showMessage`）。
- **跨机指纹口径**：按方案 §8.4 采用双 32 位 **FNV-1a** 拼 16 位小写十六进制（非 SHA-256）。固定种子（99/100/101，各 10000 tick）自检指纹：`ec2273ec79bb3880` / `56c8071ae7d86ff6` / `9643c1083abae8d4`（03 修复 §6.2 `+25` 跨区聚簇加分死分支后，100/101 基线已同步更新，多次独立运行可复现）。
- **跨目录纪律**：02/03/04 只改自己编号目录内的文件；根壳层脚本/配置、`types.ts` 与根 `package.json` 由 01 收口（契约软冻结期只增可选字段，并同步设计方案契约代码块以通过 `contract.test.ts`）。跨组问题通过工单沟通，不直接越目录改文件。
