/**
 * UI 只读快照适配器。
 *
 * Canvas 和 DOM 不应直接持有 Kernel 内部对象。此函数将快照转换为
 * 页面可以安全消费的普通数据，并复制 TypedArray，防止渲染层误改内核状态。
 */
import type { KernelSnapshot, MemoryRenderSnapshot } from '../core/types';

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

export function toUiSnapshot(snapshot: KernelSnapshot): UiSnapshot {
  // UI 只接收普通数组和浅复制指标，不获得内核内部 TypedArray 引用。
  const memory: MemoryRenderSnapshot = snapshot.memory;
  return {
    tick: snapshot.tick,
    freePoolFrames: memory.freePoolFrames,
    pageCount: memory.owner.length - memory.freePoolFrames,
    processCount: snapshot.processes.length,
    runningKseCount: snapshot.kses.filter((kse) => kse.state === 'RUNNING').length,
    metrics: { ...snapshot.metrics },
    owner: Array.from(memory.owner),
    zoneIndex: Array.from(memory.zoneIndex),
  };
}
