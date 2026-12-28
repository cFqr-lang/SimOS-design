/**
 * 世界层自然到期释放表（设计 §7.4.1）。
 *
 * 世界层定时项以桶结构 naturalFreeByTick 存放，桶内按全局单调入队序号 seq 升序处理；
 * 同时保留旧版 schedule/due 兼容接口供基础单测使用。
 */
import type { ExecContext } from '../../../../01_组长_架构与内核/src/core/types';

/** 世界层自然释放条目：持有者标签与通道 ExecContext 绑定，用于变量槽安全清理。 */
export interface NaturalFreeEntry {
  blockId: number;
  holderTag: string;
  ctx: ExecContext;
  varName: string;
  seq: number;
}

/** 旧版兼容调度参数。 */
export interface LegacyNaturalFreeInput {
  blockId: number;
  plannedFreeTick: number;
  ownerTag: string;
}

export type NaturalFreeScheduleInput = LegacyNaturalFreeInput | Omit<NaturalFreeEntry, 'seq'>;

export class NaturalFreeTable {
  // 全局单调入队序号 seq 从 1 递增：作为同一到期 tick 桶内的先后次序依据，使同 tick 多次释放顺序完全确定。
  private nextSeq = 1;
  // 按到期 tick 分桶存储（类似时间轮单层桶），使查询某 tick 到期项无需扫描全部未到期项；legacyEntries 仅为旧接口兼容保留。
  private readonly worldBuckets = new Map<number, NaturalFreeEntry[]>();
  private readonly legacyEntries: Array<LegacyNaturalFreeInput & { order: number }> = [];
  private legacyOrder = 0;

  /**
   * 兼容重载：传入旧字段 { blockId, plannedFreeTick, ownerTag } 走旧表；
   * 传入世界字段 { blockId, holderTag, ctx, varName } 走世界桶表（到期 tick 从 plannedFreeTick 取）。
   */
  schedule(entry: NaturalFreeScheduleInput): void {
    // 形态守卫：世界层条目必须走 scheduleWorld 并显式提供到期 tick，禁止误走旧兼容路径导致 ctx/varName 丢失。
    if ('holderTag' in entry) {
      throw new Error('世界自然释放条目请通过 scheduleWorld 指定 plannedFreeTick');
    }
    // 旧表按 (plannedFreeTick, blockId, order) 三级键排序：先到期时间、再块号、最后入队先后，保证同 tick 多块释放顺序稳定。
    this.legacyEntries.push({ ...entry, order: this.legacyOrder++ });
    this.legacyEntries.sort((left, right) =>
      left.plannedFreeTick - right.plannedFreeTick || left.blockId - right.blockId || left.order - right.order);
  }

  /** 旧版到期查询：按 plannedFreeTick 与 blockId 稳定顺序取出并移除。 */
  due(tick: number): LegacyNaturalFreeInput[] {
    const result: LegacyNaturalFreeInput[] = [];
    // 利用数组有序性从队首连续弹出所有 plannedFreeTick<=tick 的项，返回时剥离内部排序字段 order 只给旧契约字段。
    while (this.legacyEntries[0] && this.legacyEntries[0].plannedFreeTick <= tick) {
      const head = this.legacyEntries.shift();
      if (head) result.push({ blockId: head.blockId, plannedFreeTick: head.plannedFreeTick, ownerTag: head.ownerTag });
    }
    return result;
  }

  /** 世界层登记定时释放项，按 plannedFreeTick 入桶并分配单调 seq。 */
  scheduleWorld(entry: Omit<NaturalFreeEntry, 'seq'> & { plannedFreeTick?: number }, plannedFreeTick?: number): NaturalFreeEntry {
    // 兼容显式参数与字段两种到期时刻来源，均缺失则抛错；剔除 plannedFreeTick 字段后生成带全局单调 seq 的标准条目入桶。
    const dueTick = plannedFreeTick ?? entry.plannedFreeTick;
    if (dueTick === undefined) throw new Error('世界自然释放缺少 plannedFreeTick');
    const { plannedFreeTick: _ignored, ...rest } = entry;
    const full: NaturalFreeEntry = { ...rest, seq: this.nextSeq++ };
    this.insertIntoBucket(dueTick, full);
    return full;
  }

  /** 取出并删除本 tick 到期桶（先删 Map 键再返回按 seq 升序排列的列表）。 */
  takeDue(tick: number): NaturalFreeEntry[] {
    // 取桶先删 Map 键（铁律）：这样处理条目时若因“钉住未释放”而 requeue 到新 tick（甚至同 tick），新桶不会被本次调用误删或重复取出。
    const bucket = this.worldBuckets.get(tick);
    if (!bucket || bucket.length === 0) {
      this.worldBuckets.delete(tick);
      return [];
    }
    this.worldBuckets.delete(tick);
    // 返回前按 seq 升序排列，严格保持本 tick 内先登记先释放、重排后按新 seq 靠后的确定性次序。
    return bucket.sort((left, right) => left.seq - right.seq);
  }

  /** 钉住未释放等场景重排：赋新单调 seq 后插入新到期桶。 */
  requeue(entry: NaturalFreeEntry, newTick: number): void {
    // 重排（如缓冲仍被 DMA 钉住）时分配全新 seq 并插入新到期桶：既不丢失条目，又不让它插队到同新桶原有条目之前。
    const next: NaturalFreeEntry = { ...entry, seq: this.nextSeq++ };
    this.insertIntoBucket(newTick, next);
  }

  /** 世界桶中当前未到期总项数。 */
  // 遍历各桶统计世界层未到期释放项总数（不含旧兼容表），用于观察自然释放积压规模。
  get worldSize(): number {
    let total = 0;
    for (const bucket of this.worldBuckets.values()) total += bucket.length;
    return total;
  }

  clear(): void {
    // 清空全部桶与旧表数组并归零旧表计数；nextSeq 保持不回退，维持序号单调递增不变量。
    this.worldBuckets.clear();
    this.legacyEntries.length = 0;
  }

  get size(): number {
    return this.worldSize + this.legacyEntries.length;
  }

  private insertIntoBucket(tick: number, entry: NaturalFreeEntry): void {
    // 入桶后按 seq 排序并写回 Map：无论桶原先是否存在，都保证“桶内元素按 seq 升序”这一结构不变量。
    const bucket = this.worldBuckets.get(tick) ?? [];
    bucket.push(entry);
    bucket.sort((left, right) => left.seq - right.seq);
    this.worldBuckets.set(tick, bucket);
  }
}
