import { describe, expect, test } from 'vitest';
import { mulberry32, mixLogicalSeed } from '../../src/core/prng';
import { runBatch } from '../../src/world/batch_entry';

describe('确定性运行', () => {
  test('相同种子生成相同序列', () => {
    expect([mulberry32(1), mulberry32(2), mulberry32(3)]).toEqual([mulberry32(1), mulberry32(2), mulberry32(3)]);
    expect(mixLogicalSeed(99, 4)).toBe(mixLogicalSeed(99, 4));
  });

  test('批处理指纹稳定', () => {
    expect(runBatch(42, 100).fingerprint).toBe(runBatch(42, 100).fingerprint);
  });
});
