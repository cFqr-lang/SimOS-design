# 组长工作区

负责系统架构、公共接口、内核总装、确定性运行、跨模块集成、质量门禁和最终打包。

## 目录约定

- `docs/` 组长维护的架构决策、接口变更和集成记录
- `electron/` Electron 主进程、preload 和窗口生命周期
- `src/core/` 纯 TypeScript 内核总装、公共类型、事件总线和仿真驱动
- `src/world/` 组装后的场景入口与批处理调用边界
- `src/ui/` 组长负责的 UI 集成入口和只读快照适配
- `scripts/` 校验、边界扫描、批处理和指纹验证脚本
- `tests/` 集成测试、确定性测试和跨模块回归测试
- `reports/` 组长负责的汇总结果和验收记录
- `assets/` 应用图标与公共静态资源

## 技术基线

- TypeScript 5，`strict: true`
- Electron + Vite
- 原生 Canvas 2D 与 HTML/CSS
- 纯 TypeScript 内核，禁止依赖 DOM
- Vitest
- Node.js 24 批处理运行器与 worker 池
- electron-builder

成员目录中的代码完成后，通过公共接口合并到本目录的集成入口。`electron/` 只通过 preload 暴露受限能力，渲染进程不直接访问 Node API。
