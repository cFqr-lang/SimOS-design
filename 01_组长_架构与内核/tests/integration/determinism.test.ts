import { describe, expect, test } from 'vitest';
import { mulberry32, mixLogicalSeed } from '../../src/core/prng';
import { Kernel } from '../../src/core/kernel';
import { computeRunFingerprint } from '../../src/world/fingerprint';
import { runBatch, runExperimentJob, computeKernelFingerprint, type ExperimentJobInput } from '../../src/world/batch_entry';
import { serializeRawRunsCsv, sortExperimentRows } from '../../../04_成员_设备世界与可视化/tools/experiment_matrix';

function fpOf(kernel: Kernel): string {
  return computeRunFingerprint({
    ...kernel.memory.getFingerprintState(),
    profileSummary: kernel.policy.getFingerprintSummary(),
  });
}

describe('确定性运行', () => {
  test('相同种子生成相同序列', () => {
    expect([mulberry32(1), mulberry32(2), mulberry32(3)]).toEqual([mulberry32(1), mulberry32(2), mulberry32(3)]);
    expect(mixLogicalSeed(99, 4)).toBe(mixLogicalSeed(99, 4));
  });

  test('批处理指纹稳定（保留原断言并校验 16 位十六进制）', () => {
    const a = runBatch(42, 100);
    const b = runBatch(42, 100);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(a.run_fingerprint).toBe(a.fingerprint);
  });

  test('新旧 runBatch 重载签名一致且 invariantErrors 为空', () => {
    const legacy = runBatch(11, 3000, { cpuCount: 8 });
    const modern = runBatch({ seed: 11, ticks: 3000, cpuCount: 8 });
    expect(legacy.fingerprint).toBe(modern.fingerprint);
    expect(legacy.metrics).toEqual(modern.metrics);
    expect(legacy.invariantErrors).toEqual([]);
    expect(legacy.metrics.durationTicks).toBe(3000);
  }, 60000);

  test('不同种子（S1 10000 tick 的 11 与 22）运行指纹不同', () => {
    const r11 = runBatch({ seed: 11, ticks: 10000, scenarioId: 'S1', groupId: 'G4_OURS', cpuCount: 8 });
    const r22 = runBatch({ seed: 22, ticks: 10000, scenarioId: 'S1', groupId: 'G4_OURS', cpuCount: 8 });
    expect(r11.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(r22.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(r11.fingerprint).not.toBe(r22.fingerprint);
  }, 60000);

  test('1x 连续 step(1)、一次 step(n)、不规则分块快进、5x 步长与双实例交替步进指纹全部一致', () => {
    const base = { rootSeed: 2026001, cpuCount: 8, policyGroup: 'G4_OURS', scenarioId: 'S1' as const, backgroundDaemons: true };

    const k1 = new Kernel(base);
    for (let t = 0; t < 10000; t += 1) k1.step(1);

    const kAll = new Kernel(base);
    kAll.step(10000);

    const kFive = new Kernel(base);
    for (let i = 0; i < 2000; i += 1) kFive.step(5);

    const kChunk = new Kernel(base);
    const pattern = [7, 199, 1024, 3, 555, 64, 2500, 13, 511];
    let remain = 10000;
    let idx = 0;
    while (remain > 0) {
      const stepN = Math.min(remain, pattern[idx % pattern.length]!);
      kChunk.step(stepN);
      remain -= stepN;
      idx += 1;
    }

    // 双实例交错推进（模拟 worker / 双面板互不污染）
    const ka = new Kernel(base);
    const kb = new Kernel({ ...base, rootSeed: 777 });
    for (let round = 0; round < 200; round += 1) {
      ka.step(50);
      kb.step(37);
    }

    const expected = fpOf(k1);
    expect(fpOf(kAll)).toBe(expected);
    expect(fpOf(kFive)).toBe(expected);
    expect(fpOf(kChunk)).toBe(expected);
    expect(computeKernelFingerprint(k1)).toBe(expected);
    expect(ka.tick).toBe(10000);
    expect(fpOf(ka)).toBe(expected);
    // reset 原地重置后重跑结果与全新实例一致
    ka.reset();
    ka.step(10000);
    expect(fpOf(ka)).toBe(expected);
  }, 120000);

  test('test_determinism_multi_instance_and_parallel_order', () => {
    // 方案 §12.1 精确同名用例：同种子重复、1x/5x 步长、双实例交替指纹一致 + 模拟 worker 乱序完成排序后 CSV 逐字节一致。
    const repeatA = runBatch({ seed: 4242, ticks: 2000, scenarioId: 'S2', groupId: 'G4_OURS' });
    const repeatB = runBatch({ seed: 4242, ticks: 2000, scenarioId: 'S2', groupId: 'G4_OURS' });
    expect(repeatA.fingerprint).toBe(repeatB.fingerprint);

    const base = { rootSeed: 4242, cpuCount: 4, policyGroup: 'G4_OURS', scenarioId: 'S1' as const, backgroundDaemons: true };
    const k1 = new Kernel(base);
    for (let i = 0; i < 1500; i += 1) k1.step(1);
    const k5 = new Kernel(base);
    for (let i = 0; i < 300; i += 1) k5.step(5);
    const ka = new Kernel(base);
    const kb = new Kernel({ ...base });
    for (let r = 0; r < 150; r += 1) {
      ka.step(10);
      kb.step(10);
    }
    const expectedFp = fpOf(k1);
    expect(fpOf(k5)).toBe(expectedFp);
    expect(fpOf(ka)).toBe(expectedFp);
    expect(fpOf(kb)).toBe(expectedFp);

    // 任务清单刻意与规范排序顺序不同，再按“后提交先完成”的乱序收集结果
    const jobs: ExperimentJobInput[] = [
      { groupId: 'G4_OURS', scenarioId: 'S3', seed: 2026002, ticks: 600 },
      { groupId: 'G1_FF', scenarioId: 'S1', seed: 2026001, ticks: 600 },
      { groupId: 'G2_BF', scenarioId: 'S2', seed: 2026003, ticks: 600 },
      { groupId: 'G4_OURS', scenarioId: 'S1', seed: 2026001, ticks: 600 },
    ];
    const serialRows = jobs.map((j) => runExperimentJob(j));
    // 模拟 worker 并行完成顺序与提交顺序相反（乱序到达主线程）
    const outOfOrderCompleted = [...jobs].reverse().map((j) => runExperimentJob(j));
    const sortedSerialCsv = serializeRawRunsCsv(sortExperimentRows(serialRows));
    const sortedParallelCsv = serializeRawRunsCsv(sortExperimentRows(outOfOrderCompleted));
    // serializeRawRunsCsv 内部同样会按规范排序；确认到达行顺序确与串行顺序不同且最终 CSV 逐字节一致
    expect(outOfOrderCompleted).toEqual([...serialRows].reverse());
    expect(sortedParallelCsv).toBe(sortedSerialCsv);
    expect(serializeRawRunsCsv(outOfOrderCompleted)).toBe(serializeRawRunsCsv(serialRows)); // 直接序列化乱序完成行亦一致
    expect(sortedParallelCsv.trimEnd().split('\n')).toHaveLength(jobs.length + 1);
  }, 120000);
});
