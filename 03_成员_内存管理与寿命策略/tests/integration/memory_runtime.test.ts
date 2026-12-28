import { describe, expect, test } from 'vitest';
import { MemoryManager } from '../../src/core/memory';
import { NaturalFreeTable } from '../../../04_成员_设备世界与可视化/src/core/runtime/natural_free';

function request(pid: number, tick: number, sizeBytes: number) {
  return {
    pid, kseId: 1, creatorUtid: null, sizeBytes, isShared: false,
    isKernelOwned: false, isKernelStack: false, channel: 'BUSINESS' as const,
    allocSiteId: 'memory-fixture', anchor: null, tick,
  };
}

describe('内存运行时', () => {
  test('小对象释放后页表引用计数和 FreePool 恢复', () => {
    const memory = new MemoryManager(8);
    const first = memory.sysAlloc(request(1, 0, 1024));
    const second = memory.sysAlloc(request(1, 1, 1024));
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(memory.getRenderSnapshot(1).freePoolFrames).toBe(7);
    expect(memory.sysFree(1, 1, null, first.blockId, 2)).toBe(true);
    expect(memory.verifyInvariants()).toEqual([]);
    expect(memory.sysFree(1, 1, null, second.blockId, 3)).toBe(true);
    expect(memory.getRenderSnapshot(3).freePoolFrames).toBe(8);
  });

  test('DMA 钉住期间拒绝释放，解钉后完成延迟回收', () => {
    const memory = new MemoryManager(4);
    const result = memory.sysAlloc(request(1, 0, 512));
    expect(result.ok).toBe(true);
    expect(memory.pinBlock(result.blockId)).toBe(true);
    expect(memory.kernelFreeInternal(result.blockId, 1, 'EXIT_RECLAIM')).toBe(false);
    memory.unpinBlock(result.blockId, 2);
    expect(memory.getBlock(result.blockId)?.freed).toBe(true);
  });

  test('自然到期表按 tick 和 blockId 稳定出队', () => {
    const table = new NaturalFreeTable();
    table.schedule({ blockId: 2, plannedFreeTick: 10, ownerTag: '1:1' });
    table.schedule({ blockId: 1, plannedFreeTick: 10, ownerTag: '1:1' });
    table.schedule({ blockId: 3, plannedFreeTick: 12, ownerTag: '1:1' });
    expect(table.due(10).map((entry) => entry.blockId)).toEqual([1, 2]);
    expect(table.due(11)).toEqual([]);
    expect(table.due(12).map((entry) => entry.blockId)).toEqual([3]);
  });

  test('队列拒绝无所有权的发送者，跨进程拒收私有块后按 FIFO 移到队尾', () => {
    const memory = new MemoryManager(8);
    const first = memory.sysAlloc(request(1, 0, 64)).blockId;
    const second = memory.sysAlloc(request(1, 0, 64)).blockId;
    expect(memory.pushQueue('q', '1:2', first, 1)).toEqual({ ok: false, reason: 'INVALID' });
    expect(memory.pushQueue('q', '1:1', first, 1)).toEqual({ ok: true });
    expect(memory.pushQueue('q', '1:1', second, 1)).toEqual({ ok: true });

    expect(memory.popQueueForReceiver('q', '2:2', 2, 2)).toEqual({ status: 'INCOMPATIBLE', blockId: 0 });
    expect(memory.getBlock(first)?.handleHolders).toEqual(new Set(['QUEUE:q']));
    expect(memory.popQueueForReceiver('q', '1:u3', 1, 3)).toEqual({ status: 'OK', blockId: second });
    expect(memory.popQueueForReceiver('q', '1:u3', 1, 4)).toEqual({ status: 'OK', blockId: first });
    expect(memory.getBlock(first)?.handleHolders).toEqual(new Set(['1:u3']));
    expect(memory.popQueueForReceiver('q', '1:u3', 1, 5)).toEqual({ status: 'EMPTY', blockId: 0 });
    expect(memory.verifyInvariants()).toEqual([]);
  });
});
