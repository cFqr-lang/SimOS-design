import { describe, expect, test } from 'vitest';
import { Scheduler } from '../../src/core/scheduler';

describe('Scheduler', () => {
  test('按优先级和 ID 确定性选择 KSE', () => {
    const scheduler = new Scheduler(2, 20);
    const selected = scheduler.schedule([
      { kseId: 2, pid: 1, model: 'KLT', state: 'READY', priority: 4, cpuId: -1, remainingQuantumTicks: 0, kernelDebtTicks: 0, blockReason: null, blockUntilTick: 0, blockedOnBehalfOfUtid: null, waitingMutexId: null, heldMutexIds: new Set(), kernelStackBlockId: 0, userStackBlockId: 0, execContext: { pc: 0, currentFunc: 'main', localVars: new Map(), callFrames: [], pendingOp: null, nextOpSeq: 0, lastSyscallResult: 0, rngState: 1 }, ultDispatcherPid: null },
      { kseId: 1, pid: 1, model: 'KLT', state: 'READY', priority: 1, cpuId: -1, remainingQuantumTicks: 0, kernelDebtTicks: 0, blockReason: null, blockUntilTick: 0, blockedOnBehalfOfUtid: null, waitingMutexId: null, heldMutexIds: new Set(), kernelStackBlockId: 0, userStackBlockId: 0, execContext: { pc: 0, currentFunc: 'main', localVars: new Map(), callFrames: [], pendingOp: null, nextOpSeq: 0, lastSyscallResult: 0, rngState: 1 }, ultDispatcherPid: null },
    ]);
    expect(selected.map((item) => item.kseId)).toEqual([1, 2]);
  });
});
