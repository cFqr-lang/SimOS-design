/**
 * 确定性多核调度器基线。
 *
 * 该实现采用固定时间片 RR。每次选择就绪 KSE 时按优先级、再按 kseId
 * 排序，保证同一输入在不同机器上不会因为 Map 遍历顺序产生差异。
 */
import type { KSE, TaskState } from './types';

export class Scheduler {
  readonly cpuCount: number;
  readonly quantumTicks: number;
  private readonly running = new Map<number, number>();

  constructor(cpuCount = 4, quantumTicks = 20) {
    // 调度参数在构造时归一化，后续 tick 不再读取外部可变配置。
    this.cpuCount = Math.max(1, Math.floor(cpuCount));
    this.quantumTicks = Math.max(1, Math.floor(quantumTicks));
  }

  schedule(kses: KSE[]): KSE[] {
    // 只从 READY/RUNNING 集合中选择候选，BLOCKED 和 TERMINATED 永不占核。
    const ready = kses.filter((kse) => kse.state === 'READY' || kse.state === 'RUNNING');
    // 优先级相同使用 kseId 裁决，确保跨机器顺序一致。
    ready.sort((a, b) => a.priority - b.priority || a.kseId - b.kseId);
    const selected = ready.slice(0, this.cpuCount);
    const selectedIds = new Set(selected.map((kse) => kse.kseId));
    // 先标记选中的核，再把未选中的旧 RUNNING 实体退回 READY。
    for (const kse of kses) {
      if (selectedIds.has(kse.kseId)) {
        kse.state = 'RUNNING';
        kse.cpuId = selected.findIndex((item) => item.kseId === kse.kseId);
        if (kse.remainingQuantumTicks <= 0) kse.remainingQuantumTicks = this.quantumTicks;
      } else if (kse.state === 'RUNNING') {
        kse.state = 'READY';
        kse.cpuId = -1;
      }
    }
    return selected;
  }

  tick(kses: KSE[]): void {
    // 每个运行实体消耗一个时间片 tick，同时优先偿还内核债务。
    for (const kse of kses) {
      if (kse.state !== 'RUNNING') continue;
      if (kse.kernelDebtTicks > 0) kse.kernelDebtTicks -= 1;
      // 时间片与债务同步递减，不允许整理成本变成免费时间。
      kse.remainingQuantumTicks -= 1;
      if (kse.remainingQuantumTicks <= 0) kse.state = 'READY';
    }
  }

  wakeExpired(kses: KSE[], tick: number): void {
    // 到期唤醒只处理虚拟定时器，不触碰外设 IRQ 等其他唤醒来源。
    for (const kse of kses) {
      if (kse.state === 'BLOCKED' && kse.blockUntilTick > 0 && kse.blockUntilTick <= tick) {
        kse.state = 'READY';
        kse.blockReason = null;
        kse.blockUntilTick = 0;
      }
    }
  }
}
