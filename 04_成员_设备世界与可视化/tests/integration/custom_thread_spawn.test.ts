/**
 * 视图一左侧进程树“自定义添加线程”辅助逻辑回归测试：
 * 验证向已有进程批量添加 KLT / ULT / LWP / FIBER / KTHREAD，以及新建独立进程并添加线程的真实内核行为。
 */
import { describe, expect, test } from 'vitest';
import { Kernel } from '../../../01_组长_架构与内核/src/core/kernel';
import { buildScenarioPlan } from '../../src/world/scenarios';
import {
  estimateStackFrames,
  spawnCustomThreads,
  spawnScenarioMatchedThreads,
} from '../../src/ui/custom_thread_spawn';

describe('视图一自定义添加线程（spawnCustomThreads）', () => {
  test('栈片估算公式与各线程模型物理栈规格严格一致', () => {
    expect(estimateStackFrames('KLT', 3, false)).toBe(18);
    expect(estimateStackFrames('LWP', 2, false)).toBe(12);
    expect(estimateStackFrames('KTHREAD', 2, false)).toBe(8);
    expect(estimateStackFrames('ULT', 4, false)).toBe(8);
    expect(estimateStackFrames('FIBER', 10, false)).toBe(0);
    expect(estimateStackFrames('ULT', 4, true)).toBe(12); // pureCarrier 4 + 4*2
  });

  test('支持向已有进程批量添加 KLT 与 ULT/FIBER，以及新建独立宿主进程并批量添加线程', () => {
    const kernel = new Kernel({
      rootSeed: 42,
      cpuCount: 8,
      schedulerAlgorithm: 'RR',
      policyGroup: 'G4_OURS',
      backgroundDaemons: true,
    });
    kernel.loadScenarioPlan(buildScenarioPlan('S1', 42));
    kernel.step(50);

    const snapBefore = kernel.snapshot();
    const targetProc = snapBefore.processes.find((p) => !p.isKernelProcess && p.state !== 'TERMINATED');
    expect(targetProc).toBeDefined();
    const pid = targetProc!.pid;
    const beforeKses = snapBefore.kses.filter((k) => k.pid === pid && k.state !== 'TERMINATED').length;
    const beforeUcbs = snapBefore.ucbs.filter((u) => u.pid === pid && u.state !== 'TERMINATED').length;

    const r1 = spawnCustomThreads(kernel, {
      target: pid,
      model: 'KLT',
      count: 3,
      scriptFunc: 'wl_io_heavy',
    });
    expect(r1.createdCount).toBe(3);
    expect(r1.queuedCount).toBe(0);

    const r2 = spawnCustomThreads(kernel, {
      target: pid,
      model: 'FIBER',
      count: 4,
      scriptFunc: 's3_fiber_packet',
    });
    expect(r2.createdCount).toBe(4);

    const snapAfter = kernel.snapshot();
    expect(snapAfter.kses.filter((k) => k.pid === pid && k.state !== 'TERMINATED').length).toBe(beforeKses + 3);
    expect(snapAfter.ucbs.filter((u) => u.pid === pid && u.state !== 'TERMINATED').length).toBe(beforeUcbs + 4);

    // 新建独立用户进程并添加 5 个 ULT
    const r3 = spawnCustomThreads(kernel, {
      target: 'new_process',
      programName: 'MyWorker',
      model: 'ULT',
      count: 5,
      scriptFunc: 's3_ult_worker',
    });
    expect(r3.createdNewProcess).toBe(true);
    expect(r3.createdCount).toBe(5);
    const createdProc = kernel.snapshot().processes.find((p) => p.pid === r3.targetPid);
    expect(createdProc?.programName).toBe('MyWorker');
    expect(kernel.snapshot().ucbs.filter((u) => u.pid === r3.targetPid && u.model === 'ULT').length).toBe(5);

    kernel.step(50);
    expect(kernel.tick).toBe(100);

    // 验证删除接口：逐个终止刚添加的 KLT 与 FIBER，并验证数量回落
    for (const kseId of r1.createdIds) kernel.terminateKse(kseId);
    for (const utid of r2.createdIds) kernel.terminateUcb(utid);
    const snapDeleted = kernel.snapshot();
    expect(snapDeleted.kses.filter((k) => k.pid === pid && k.state !== 'TERMINATED').length).toBeLessThanOrEqual(beforeKses);
    expect(snapDeleted.ucbs.filter((u) => u.pid === pid && u.state !== 'TERMINATED').length).toBeLessThanOrEqual(beforeUcbs);
  });

  test('按场景自动补齐/添加线程进程（S2/S4/S5/S6/H-S1/H-S2 初始即有对应工作线程）', () => {
    for (const sc of ['S2', 'S4', 'S5', 'S6', 'H-S1', 'H-S2'] as const) {
      const k = new Kernel({
        rootSeed: 42,
        cpuCount: 8,
        schedulerAlgorithm: 'RR',
        policyGroup: 'G4_OURS',
        backgroundDaemons: true,
      });
      k.loadScenarioPlan(buildScenarioPlan(sc, 42));
      const res = spawnScenarioMatchedThreads(k, sc, 'initial');
      expect(res.addedThreads).toBeGreaterThan(0);
      const snap = k.snapshot();
      const workerKses = snap.kses.filter((t) => !t.worldDriven && t.model !== 'PROCESS_MAIN');
      expect(workerKses.length).toBeGreaterThan(0);
    }
  });
});
