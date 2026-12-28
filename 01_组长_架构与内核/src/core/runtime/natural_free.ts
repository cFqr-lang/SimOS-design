/**
 * 世界层自然到期释放表。
 *
 * S4/S6 的固定到达率不能用覆盖整个持有期的 SLEEP 实现，因此由该表保存
 * plannedFreeTick。每 tick 只处理到期项，并以原句柄持有者身份调用释放。
 */
import type { NaturalFreeEntry } from '../types';

export class NaturalFreeTable {
  private readonly entries: NaturalFreeEntry[] = [];

  schedule(entry: NaturalFreeEntry): void {
    // 同一 tick 按 blockId 排序，避免完成顺序影响指纹。
    this.entries.push(entry);
    this.entries.sort((left, right) => left.plannedFreeTick - right.plannedFreeTick || left.blockId - right.blockId);
  }

  due(tick: number): NaturalFreeEntry[] {
    // 只取已经到期的前缀，未来释放项继续保留在表中。
    const result: NaturalFreeEntry[] = [];
    while (this.entries[0] && this.entries[0].plannedFreeTick <= tick) {
      result.push(this.entries.shift() as NaturalFreeEntry);
    }
    return result;
  }

  get size(): number { return this.entries.length; }
}
