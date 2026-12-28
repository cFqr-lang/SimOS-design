import { describe, expect, test } from 'vitest';
import { Kernel } from '../../../01_组长_架构与内核/src/core/kernel';
import { buildAllocSiteId, type MicroInstr } from '../../../01_组长_架构与内核/src/core/types';
import { loadFunction } from '../../src/world/interpreter';

describe('微指令解释器', () => {
  test('CALL/RETURN 恢复调用点并以实际函数和静态站点登记调用', () => {
    const kernel = new Kernel({ cpuCount: 1 });
    const pcb = kernel.createProcess('test', 1);
    const exec = kernel.threads.getKse(pcb.kseIds[0]!)!.execContext;
    kernel.loadScript('main', [{ op: 'CALL', func: 'worker' }, { op: 'EXIT' }]);
    const worker: MicroInstr[] = [{ op: 'MALLOC', size: 64, saveAs: 'buf' }, { op: 'RETURN' }];
    kernel.loadScript('worker', worker);
    // 主 KSE 承担 15 tick 创建债，还债后按量子内继续执行 CALL/MALLOC/RETURN
    for (let i = 0; i < 200 && !(exec.currentFunc === 'main' && exec.pc === 1 && exec.localVars.get('buf') !== undefined); i += 1) kernel.step(1);
    const loaded = loadFunction(worker);
    expect(loaded.map((item) => item.siteTag)).toEqual(['N0', 'N1']);
    expect(exec.siteCallCounts.get(buildAllocSiteId('worker', loaded[0]!.siteTag))).toBe(1);
    expect(exec.localVars.get('buf')).toBeGreaterThan(0);
    expect(exec.currentFunc).toBe('main');
    expect(exec.pc).toBe(1);
  });

  test('嵌套 LOOP 的同一条指令保留同一个静态站点且不拼迭代号', () => {
    const loaded = loadFunction([{ op: 'LOOP', times: 2, body: [
      { op: 'LOOP', times: 2, body: [{ op: 'MALLOC', size: 64, saveAs: 'buf' }] },
    ] }, { op: 'EXIT' }]);
    // 非 LOOP 原始指令统一编号：内层 MALLOC 为 N0（LOOP 不消耗编号），EXIT 为 N1。
    expect(loaded.map((item) => item.siteTag)).toEqual(['N0', 'N0', 'N0', 'N0', 'N1']);

    const simple = loadFunction([
      { op: 'MALLOC', size: 64, saveAs: 'a' }, { op: 'SLEEP', ticks: 1 }, { op: 'FREE', varName: 'a' },
    ]);
    expect(simple.map((item) => item.siteTag)).toEqual(['N0', 'N1', 'N2']);

    const outerLoop = loadFunction([
      { op: 'LOOP', times: 10, body: [{ op: 'MALLOC', size: 64, saveAs: 'b' }] }, { op: 'EXIT' },
    ]);
    expect(outerLoop.slice(0, 10).every((item) => item.siteTag === 'N0')).toBe(true);
    expect(outerLoop[10]?.siteTag).toBe('N1');
    // 展开后的每条指令 siteTag 本身不含任何迭代序号后缀。
    for (const item of outerLoop) expect(item.siteTag).toMatch(/^N\d+$/);
  });

  test('MALLOC 每 20 tick 重试一次，四次失败只记一个宏拒绝', () => {
    const kernel = new Kernel({ totalFrames: 1, cpuCount: 1 });
    const pcb = kernel.createProcess('oom', 1);
    const exec = kernel.threads.getKse(pcb.kseIds[0]!)!.execContext;
    kernel.loadScript('main', [{ op: 'MALLOC', size: 8192, saveAs: 'buf' }]);

    // 主 KSE 有 15 tick 创建债；栈不足不影响 MALLOC 宏进入。首次失败发生 tick 记为 t0
    let t0 = -1;
    for (let i = 0; i < 60 && t0 < 0; i += 1) {
      kernel.step(1);
      if (exec.pendingOp?.kind === 'MALLOC_RETRY') t0 = kernel.tick;
    }
    expect(t0).toBeGreaterThan(0);
    expect(exec.pendingOp).toMatchObject({ kind: 'MALLOC_RETRY', retriesLeft: 3, resumePc: 1 });
    for (const retriesLeft of [2, 1]) {
      kernel.step(19);
      expect(exec.pendingOp).toMatchObject({ retriesLeft: retriesLeft + 1 });
      kernel.step(1);
      expect(exec.pendingOp).toMatchObject({ kind: 'MALLOC_RETRY', retriesLeft, resumePc: 1 });
      expect(exec.pc).toBe(0);
      expect(kernel.memory.getMetrics().oomRejectCount).toBe(0);
    }
    kernel.step(20);
    expect(kernel.tick).toBe(t0 + 60);
    expect(exec.pendingOp).toBeNull();
    expect(exec.pc).toBe(1);
    expect(exec.localVars.get('buf')).toBe(0);
    expect([...exec.siteCallCounts.values()]).toEqual([1]);
    expect(kernel.memory.getMetrics()).toMatchObject({ initialStarveCount: 4, oomRejectCount: 1, oomRejectBig: 1 });
  });
});
