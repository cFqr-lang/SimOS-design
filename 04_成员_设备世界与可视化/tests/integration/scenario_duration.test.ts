/**
 * 可变时长场景计划回归测试：
 * 1. 未传 durationTicks 时保持 20000 tick 契约基线完全不变；
 * 2. 传入更长 durationTicks（如 60000）时平稳周期延拓外部到达/世界批次并保持序号严格无碰撞，Kernel 可完整跑完。
 */
import { describe, expect, test } from 'vitest';
import { Kernel } from '../../../01_组长_架构与内核/src/core/kernel';
import { buildScenarioPlan } from '../../src/world/scenarios';

describe('buildScenarioPlan 可变仿真总时长', () => {
  test('默认未传 durationTicks 时仍严格保持 20000 tick 契约不变', () => {
    const base = buildScenarioPlan('S4', 42);
    const same = buildScenarioPlan('S4', 42, { durationTicks: 20000 });
    expect(base.durationTicks).toBe(20000);
    expect(same.durationTicks).toBe(20000);
    expect(same.batchArrivalPlan.length).toBe(base.batchArrivalPlan.length);
  });

  test('缩短到 10000 与拉长到 60000 时序号与 itemKey 严格无碰撞且内核可完整跑到终点', () => {
    const shortS2 = buildScenarioPlan('S2', 42, { durationTicks: 10000 });
    expect(shortS2.durationTicks).toBe(10000);
    expect(shortS2.spawnPlan.every((s) => s.emitTick < 10000)).toBe(true);
    expect(shortS2.batchArrivalPlan.every((b) => b.emitTick < 10000)).toBe(true);

    const longS4 = buildScenarioPlan('S4', 42, { durationTicks: 60000 });
    expect(longS4.durationTicks).toBe(60000);
    const itemKeys = new Set<string>();
    const negOrdinals = new Set<number>();
    for (const batch of longS4.batchArrivalPlan) {
      expect(batch.emitTick).toBeLessThan(60000);
      for (const item of batch.items) {
        expect(itemKeys.has(item.itemKey)).toBe(false);
        expect(negOrdinals.has(item.logicalTaskOrdinal)).toBe(false);
        itemKeys.add(item.itemKey);
        negOrdinals.add(item.logicalTaskOrdinal);
      }
    }
    expect(longS4.batchArrivalPlan.some((b) => b.emitTick >= 40000)).toBe(true);

    const longS2 = buildScenarioPlan('S2', 42, { durationTicks: 40000 });
    const arrivalSeqs = new Set<number>();
    for (const s of longS2.spawnPlan) {
      expect(s.emitTick).toBeLessThan(40000);
      expect(arrivalSeqs.has(s.arrivalSeq)).toBe(false);
      arrivalSeqs.add(s.arrivalSeq);
    }

    const kernel = new Kernel({
      rootSeed: 42,
      cpuCount: 8,
      schedulerAlgorithm: 'RR',
      policyGroup: 'G4_OURS',
      backgroundDaemons: true,
    });
    kernel.loadScenarioPlan(longS4);
    kernel.step(60000);
    expect(kernel.tick).toBe(60000);
    // 延拓至 60000 tick 后 worldChannels 持续稳定投递：总释放块数与 Slab 整片归还次数均显著高于 20000 tick 单周期基准
    const longMetrics = kernel.getMetricsSnapshot();
    expect(longMetrics.blocksFreedCount).toBeGreaterThan(15000);
    expect(longMetrics.slabPagesRecycled).toBeGreaterThan(1200);
  });
});
