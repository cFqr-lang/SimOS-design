/**
 * 页片池时间积分采样器（设计 §8.2，SAMPLE_STRIDE = 16）。
 * 每 16 tick 采样一次 FreePool 水位与碎片滞留字节，供期末计算均值与积分比值。
 */
// 固定 16 tick 采样步长：既均匀覆盖整个仿真周期做时间加权积分，又避免每 tick 全表扫描碎片带来的性能开销。
export const SAMPLE_STRIDE = 16;

// 单次采样输入只包含水位片数与滞留字节两个标量，采样函数由 MemoryManager 按统一口径现算传入。
export interface SampleInputs {
  // 采样时刻公共 FreePool 中的物理片数。
  freePoolFrames: number;
  // 采样时刻碎片滞留字节（非共享空槽字节 + 独占组页尾未用字节）。
  strandedBytes: number;
}

export class MetricsSampler {
  // 已推进到的逻辑时钟，确保时钟只前进不后退，防止重复区间被二次采样。
  currentTick = 0;
  // 累计有效采样点数，作为各均值指标的分母。
  sampleCount = 0;
  // 各采样点公共空闲千分比的累加和，供期末求均值。
  freePoolPermilleSum = 0;
  // 采样点中公共池为 0 的次数，用于估算池耗尽时间占比（G3 下因固定切分接近 1000‰ 属预期现象）。
  emptySampleCount = 0;
  // 各采样点滞留字节之和；未乘步长，均值计算与积分计算分别按需取用。
  sumStrandedSampledBytes = 0;
  // 各采样点滞留字节占总物理字节千分比的累加和。
  strandedWastePermilleSum = 0;
  idleFrameSampleSum = 0; // 每 16 tick 采样的 freePoolFrames 原始值累加（供指纹使用）

  // 构造时锁定总物理字节数（totalFrames*4096），避免后续每次采样重复换算容量分母。
  constructor(private readonly totalBytes: number) {}

  /** 推进仿真时钟到目标 tick，并对跨越的每个 16 的倍数 tick 精确采样一次。 */
  advanceTo(targetTick: number, sampleFn: () => SampleInputs): void {
    // 非有限时间直接忽略；向下取整保证采样边界都是整数 tick。
    if (!Number.isFinite(targetTick)) return;
    const target = Math.max(0, Math.floor(targetTick));
    // 单调时钟守卫：重复 onTick 同一时刻或回退时间不会重复累加样本，保证指标幂等。
    if (target <= this.currentTick) return;
    const start = this.currentTick + 1;
    // 只遍历落在 (currentTick, target] 内的 16 倍数，避免空转逐 tick 循环
    const firstMultiple = Math.ceil(start / SAMPLE_STRIDE) * SAMPLE_STRIDE;
    // 直接从首个跨过的 16 倍数起跳，时间复杂度只与实际跨过的采样点数成正比而非 tick 差值。
    for (let t = firstMultiple; t <= target; t += SAMPLE_STRIDE) {
      const input = sampleFn();
      this.sampleCount += 1;
      // 分母用总片数 totalBytes/4096，与当前运行 totalFrames 自适应，千分比取整保持纯整数运算。
      this.freePoolPermilleSum += Math.floor((input.freePoolFrames * 1000) / (this.totalBytes / 4096));
      this.idleFrameSampleSum += input.freePoolFrames;
      if (input.freePoolFrames === 0) this.emptySampleCount += 1;
      this.sumStrandedSampledBytes += input.strandedBytes;
      // 页内滞留浪费率按固定总容量千分比计入累加器。这里保留未取整的千分比：
      // 单点小于约 16.8KB 时先 floor 会变成 0，多个非零采样最终都“塌缩”为零；
      // 累加完整精度、期末求时间均值时再 floor，才符合 §8.2 的时间平均口径。
      this.strandedWastePermilleSum += (input.strandedBytes * 1000) / this.totalBytes;
    }
    // 循环结束后一次性推进时钟游标；即使中途无采样点跨过，也要记录已推进到 target。
    this.currentTick = target;
  }

  // 平均公共池水位千分比：分母用 max(1, sampleCount) 防仿真极短尚未到 16 tick 时出现除零。
  meanFreePoolPermille(): number {
    return Math.floor(this.freePoolPermilleSum / Math.max(1, this.sampleCount));
  }

  // 公共池耗尽时间千分比：以采样点占比近似时间占比，固定时长下跨策略可直接比较。
  poolEmptyTimePermille(): number {
    return Math.floor((this.emptySampleCount * 1000) / Math.max(1, this.sampleCount));
  }

  // 时间平均滞留字节：只反映被困字节规模的时间均值，必须与释放吞吐配对解读以防“少分配显干净”。
  meanStrandedBytes(): number {
    return Math.floor(this.sumStrandedSampledBytes / Math.max(1, this.sampleCount));
  }

  // 单位正常释放块的滞留字节时间积分：乘回步长 16 近似 sum(bytes*dt)，再除以正常释放块数消除吞吐偏差。
  strandedByteTicksPerFreedBlock(blocksFreedCount: number): number {
    return Math.floor((this.sumStrandedSampledBytes * SAMPLE_STRIDE) / Math.max(1, blocksFreedCount));
  }

  // 平均页内滞留浪费千分比：固定以总容量为分母，避免随占用量变化而缩放失真。
  strandedWastePermille(): number {
    return Math.floor(this.strandedWastePermilleSum / Math.max(1, this.sampleCount));
  }
}
