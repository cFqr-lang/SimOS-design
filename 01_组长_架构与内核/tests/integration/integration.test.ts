import { describe, expect, test } from 'vitest';
import { Kernel } from '../../src/core/kernel';

describe('Kernel 集成闭环', () => {
  test('创建进程、推进 tick 并保持内存不变量', () => {
    const kernel = new Kernel({ rootSeed: 7, totalFrames: 64, cpuCount: 1 });
    kernel.createProcess('test', 1);
    kernel.step(20);
    expect(kernel.snapshot().tick).toBe(20);
    expect(kernel.verify()).toEqual([]);
  });
});
