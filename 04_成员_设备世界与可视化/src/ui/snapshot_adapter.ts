/**
 * UI 只读快照适配器。
 *
 * Canvas 和 DOM 不应直接持有 Kernel 内部对象。此函数将快照转换为
 * 页面可以安全消费的普通数据，并复制 TypedArray，防止渲染层误改内核状态。
 */
import type { Kernel } from '../../../01_组长_架构与内核/src/core/kernel';

// 工作台快照直接跟随演示总装的返回类型，公共实验快照由 types.ts 定义。
type KernelSnapshot = ReturnType<Kernel['snapshot']>;

// 面向 UI 的精简快照视图模型：只保留面板所需的统计值与普通数组。
export interface UiSnapshot {
  tick: number;
  freePoolFrames: number;
  pageCount: number;
  processCount: number;
  runningKseCount: number;
  metrics: KernelSnapshot['metrics'];
  owner: number[];
  zoneIndex: number[];
}

// 将内核只读快照裁剪并拷贝为 UI 安全快照，避免画布或面板持有内核可变缓冲引用。
export function toUiSnapshot(snapshot: KernelSnapshot): UiSnapshot {
  // UI 只接收普通数组和浅复制指标，不获得内核内部 TypedArray 引用。
  const memory = snapshot.memory;
  return {
    tick: snapshot.tick,
    // 直接透传公共空闲片池帧数。
    freePoolFrames: memory.freePoolFrames,
    // 用 owner 映射表总长度减去空闲片数估算已分配物理片数。
    pageCount: memory.owner.length - memory.freePoolFrames,
    processCount: snapshot.processes.length,
    // 统计当前处于 RUNNING 状态的内核执行实体数。
    runningKseCount: snapshot.kses.filter((kse) => kse.state === 'RUNNING').length,
    // 浅拷贝指标对象，后续内核更新不会原地改写 UI 持有的数值。
    metrics: { ...snapshot.metrics },
    // 把 TypedArray 转为独立普通数组副本，隔离内存视图。
    owner: Array.from(memory.owner),
    zoneIndex: Array.from(memory.zoneIndex),
  };
}
