/**
 * 世界层固定计划桥的数据索引（设计 §7.4.1）。
 * 只保存计划索引、通道代表 KSE 映射、LWP 载体组与在途任务表，不自行推进时钟。
 */
import type {
  InitialProcessSpec, InitialThreadSpec, PlannedBatch, ScenarioPlan, SpawnPlanItem,
} from '../../world/scenario_types';

export interface WorldAllocTask {
  batch: PlannedBatch;
  item: PlannedBatch['items'][number];
  channelKseId: number;
  retriesLeft: number;
  nextAttemptTick: number;
  firstAttemptDone: boolean;
}

export interface IndexedSpawnItem {
  item: SpawnPlanItem;
  index: number;
}

export class WorldBridgeState {
  // 本类只做世界层固定计划的索引与映射存储，绝不自行推进时钟；processedBatchIndices/processedSpawnIndices 确保计划项恰好投递一次。
  plan: ScenarioPlan | null = null;
  readonly processedBatchIndices = new Set<number>();
  readonly processedSpawnIndices = new Set<number>();
  // channelKseByKey 绑定世界通道代表 KSE；lwpGroups 维护 LWP 载体组；pendingInitialThreads 暂存延迟创建进程的初始线程规格；worldAllocPending 存放未完成的分配重试任务。
  readonly channelKseByKey = new Map<string, number>();
  readonly lwpGroups = new Map<string, number[]>();
  readonly pendingInitialThreads = new Map<number, InitialThreadSpec[]>();
  readonly worldAllocPending: WorldAllocTask[] = [];

  // 三类计划分别按触发 tick 建倒排索引，把每 tick 的到期查找从全计划线性扫描降为 Map 常数时间查询。
  private readonly batchesByTick = new Map<number, number[]>();
  private readonly spawnsByTick = new Map<number, IndexedSpawnItem[]>();
  private readonly processesByTick = new Map<number, InitialProcessSpec[]>();

  loadPlan(plan: ScenarioPlan): void {
    // 先彻底重置再装载：防止上一场场景遗留的已处理下标或通道绑定误跳过新计划的投递。
    this.reset();
    this.plan = plan;
    // 批次按 emitTick 分桶并只存原数组下标 index，与 processedBatchIndices 的下标去重口径严格一致。
    plan.batchArrivalPlan.forEach((batch, index) => {
      const list = this.batchesByTick.get(batch.emitTick) ?? [];
      list.push(index);
      this.batchesByTick.set(batch.emitTick, list);
    });
    // 派生计划按 emitTick 分桶，元素同时携带原数组下标 index，供同 tick 排序平局决胜与处理去重使用。
    plan.spawnPlan.forEach((item, index) => {
      if (!this.spawnsByTick.has(item.emitTick)) this.spawnsByTick.set(item.emitTick, []);
      this.spawnsByTick.get(item.emitTick)!.push({ item, index });
    });
    // 方案 §7.4.1 次序约束：同 tick 派生项按 arrivalSeq 升序排列，arrivalSeq 相同时按原数组下标升序（显式平局键保证绝对稳定）。
    for (const list of this.spawnsByTick.values()) {
      // 同 tick 按 arrivalSeq 升序、同 arrivalSeq 保持数组原顺序（ES sort 稳定）
      list.sort((left, right) => (left.item.arrivalSeq - right.item.arrivalSeq) || (left.index - right.index));
    }
    // 初始进程规格按 createAtTick 分桶，未指定 createAtTick 默认归入 tick=0 立即创建组，桶内保持声明顺序。
    for (const spec of plan.processes) {
      const tick = spec.createAtTick ?? 0;
      const list = this.processesByTick.get(tick) ?? [];
      list.push(spec);
      this.processesByTick.set(tick, list);
    }
  }

  reset(): void {
    // 清空计划引用、已处理集合、通道与载体组映射、延迟线程队列、在途分配数组及全部三个 tick 倒排索引。
    this.plan = null;
    this.processedBatchIndices.clear();
    this.processedSpawnIndices.clear();
    this.channelKseByKey.clear();
    this.lwpGroups.clear();
    this.pendingInitialThreads.clear();
    this.worldAllocPending.length = 0;
    this.batchesByTick.clear();
    this.spawnsByTick.clear();
    this.processesByTick.clear();
  }

  batchesForTick(tick: number): number[] {
    // 无到期批次时返回空数组，简化主循环遍历写法（调用方只读遍历，不修改内部桶数组）。
    return this.batchesByTick.get(tick) ?? [];
  }

  spawnsForTick(tick: number): IndexedSpawnItem[] {
    return this.spawnsByTick.get(tick) ?? [];
  }

  processSpecsForTick(tick: number): InitialProcessSpec[] {
    return this.processesByTick.get(tick) ?? [];
  }

  channelKey(pid: number, channelTag: string): string {
    // 通道键以 `${pid}:${channelTag}` 隔离，保证不同进程的同名逻辑通道各自映射到本进程的代表 KSE。
    return `${pid}:${channelTag}`;
  }

  setChannelKse(pid: number, channelTag: string, kseId: number): void {
    this.channelKseByKey.set(this.channelKey(pid, channelTag), kseId);
  }

  getChannelKse(pid: number, channelTag: string): number | undefined {
    return this.channelKseByKey.get(this.channelKey(pid, channelTag));
  }

  lwpGroupKey(pid: number, tag?: string): string {
    // LWP 组键缺省规则：未指定组标签时归入进程默认组 `${pid}::__default_lwp`，使无标签的载体创建与 UCB 绑定自动对齐。
    return tag ?? `${pid}::__default_lwp`;
  }
}
