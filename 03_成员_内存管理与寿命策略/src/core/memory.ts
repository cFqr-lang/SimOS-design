/**
 * 内存管理器对外入口（B 模块）。
 * 具体实现拆分在 ./memory/ 目录下，此处统一导出 MemoryManager 门面与兼容类型别名。
 */
// 仅引入渲染快照与指标快照类型，门面文件本身不产生任何运行时依赖副作用。
import type { MemoryRenderSnapshot, MetricsSnapshot } from '../../../01_组长_架构与内核/src/core/types';

// 统一从拆分后的实现文件转发内存管理器类与业务用户块判定函数，保持外部导入路径稳定。
export { MemoryManager, isBusinessUserBlock } from './memory/manager';
// 转发页片池模式类型，供内核与界面按三种池模式做类型标注。
export type { PoolMode } from './memory/pool';
// 转发标准页式地址翻译纯函数，方便测试与调试直接按 MMU 公式核对映射。
export { translateVirtualAddress } from './memory/pagetable';
// 导出经典页置换离线实验内核：OPT/FIFO/LRU/Clock/LFU/MFU 均返回可复现轨迹与缺页率。
// 这是独立算法基准，不接入在线策略路由；其中 OPT 的 usesFutureKnowledge 明确标为离线参考。
export {
  PAGE_REPLACEMENT_POLICIES, OFFLINE_PAGE_REPLACEMENT_POLICIES,
  isOfflinePageReplacementPolicy, simulatePageReplacement,
} from './memory/classic_replacement';
export type {
  PageReplacementPolicy, PageReplacementResult, PageReplacementStep,
} from './memory/classic_replacement';
// 类型转发与上面值转发分开声明，避免类型在编译后被误当作运行时值导出。
export type { MemoryRenderSnapshot, MetricsSnapshot } from '../../../01_组长_架构与内核/src/core/types';

/** 兼容旧内存快照类型别名（含公共空闲片数、当前 tick 与物理片归属数组）。 */
// 在渲染快照基础上冗余附带当前时钟与归属数组副本，兼容旧版界面直接读取整型归属编码的写法。
export type MemorySnapshot = MemoryRenderSnapshot & {
  // 公共 FreePool 当前空闲片数，供旧视图直接计算全局空闲比例。
  freePoolFrames: number;
  // 快照对应的逻辑仿真时刻，避免旧调用方额外查询内核时钟造成读数不一致。
  tick: number;
  // 物理片归属编码数组：-1 公共空闲、-2 全局混放占用、0..K-1 对应寿命区下标。
  owner: Int16Array;
};

/** 兼容旧 Demo 指标结构扩展（返回完整 41 字段 MetricsSnapshot 及常用统计冗余字段）。 */
// 交叉类型在完整指标快照外补齐旧演示页用到的四个快捷字段，免改旧界面取值代码。
export type DemoMetrics = MetricsSnapshot & {
  // 指标统计截止的当前仿真 tick。
  tick: number;
  // 成功分配次数累计，便于旧演示直接展示分配吞吐。
  allocCount: number;
  // 成功释放次数累计，与分配次数配对观察净增长。
  freeCount: number;
  // 滞留字节按采样步长折算的时间积分估计，供旧图表直接绘制。
  strandedByteTicks: number;
};

/** 兼容旧演示快照结构扩展。 */
// 与 MemorySnapshot 结构相同，单独命名是为了不破坏历史代码里对 DemoMemorySnapshot 的类型引用。
export type DemoMemorySnapshot = MemoryRenderSnapshot & {
  // 公共空闲片数冗余字段，供旧演示份额条直接渲染。
  freePoolFrames: number;
  // 快照采样时刻。
  tick: number;
  // 物理片整数归属表，索引即物理页框号 PFN。
  owner: Int16Array;
};
