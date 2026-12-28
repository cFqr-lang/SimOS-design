# 组长工作区

负责系统架构、公共接口、内核总装、确定性运行、跨模块集成、质量门禁和最终打包。

## 目录约定

- `docs/` 组长维护的架构决策、接口变更和集成记录
- `electron/` Electron 主进程、preload 和窗口生命周期
- `src/core/` 纯 TypeScript 内核总装、公共类型、调度、内存、设备和同步原语
- `src/world/` 组装后的场景入口与批处理调用边界
- `src/ui/` UI 集成入口和只读快照适配
- `scripts/` 校验、确定性自检和批处理脚本
- `tests/` 集成测试、确定性测试和跨模块回归测试
- `reports/` 组长负责的汇总结果和验收记录
- `assets/` 应用图标与公共静态资源

## 当前可运行闭环

- `src/core/types.ts` 定义四人协作共享的数据契约
- `src/core/memory.ts` 提供确定性 FreePool、Slab、独占页组、DMA 钉住和页表回收底座
- `src/core/kernel.ts` 连接进程表、线程表、调度器、同步对象、设备和内存
- `src/ui/main.ts` 通过只读快照渲染最小工作台
- `src/world/batch_entry.ts` 提供无头批处理和稳定指纹
- `scripts/check_boundaries.mjs` 扫描显式 `any`、系统时钟和非确定性随机源

## 验证命令

从仓库根目录执行：

```powershell
npx tsc -p .\01_组长_架构与内核\tsconfig.json --noEmit
node .\01_组长_架构与内核\scripts\check_boundaries.mjs .\01_组长_架构与内核
npx vitest run .\01_组长_架构与内核\tests\integration
npx vite build --config .\01_组长_架构与内核\vite.config.ts
```

组长目录不放 `package.json`、`package-lock.json` 或 `node_modules`。所有依赖从仓库根目录统一解析。

成员目录中的代码完成后，通过公共接口合并到组长目录的集成入口。Electron 主进程只通过 preload 暴露受限能力，渲染进程不直接访问 Node API。
