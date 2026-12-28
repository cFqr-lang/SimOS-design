/**
 * 确定性 32 位伪随机源。
 *
 * 内核、场景和测试都必须从显式种子派生随机状态，禁止使用 Math.random。
 * 每次调用只返回整数状态，保证相同根种子在不同机器上得到相同序列。
 */
export function mulberry32(state: number): number {
  // 所有中间步骤使用 32 位整数运算，避免浮点乘法精度差异。
  let value = (state + 0x6D2B79F5) | 0;
  value = Math.imul(value ^ (value >>> 15), value | 1);
  value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
  return (value ^ (value >>> 14)) >>> 0;
}

export function nextRandom(state: number): { state: number; value: number } {
  // 返回新状态和 [0,1) 浮点视图，调用方必须保存新 state。
  const next = mulberry32(state);
  return { state: next, value: next / 0x100000000 };
}

export function randomInt(state: number, min: number, max: number): { state: number; value: number } {
  // 整数采样先校验范围，避免无效区间悄悄产生错误负载。
  if (!Number.isInteger(min) || !Number.isInteger(max) || max < min) {
    throw new RangeError('randomInt 的范围必须是有效整数区间');
  }

  const result = nextRandom(state);
  const value = min + Math.floor(result.value * (max - min + 1));
  return { state: result.state, value };
}

export function mixLogicalSeed(rootSeed: number, arrivalSeq: number, spawnOrdinalWithinTask = 0): number {
  // 使用 v2.5.5 的三输入整数混合。公开的运行期 KSE ID 不参与派生。
  let value = (rootSeed ^ 0x9E3779B9) >>> 0;
  value = Math.imul(value ^ arrivalSeq, 0x85EBCA6B) >>> 0;
  value ^= value >>> 13;
  value = Math.imul(value ^ spawnOrdinalWithinTask, 0xC2B2AE35) >>> 0;
  return (value ^ (value >>> 16)) >>> 0;
}

export function hashText(text: string): number {
  // 文本哈希用于静态键，不承担密码学安全职责。
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}
