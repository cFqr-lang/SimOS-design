/**
 * 全局外部派生重试队列（设计 §3.3 L322、§7.4.1）。
 * 严格按 arrivalSeq 升序排列（同 arrivalSeq 保持入队先后）；每 20 tick 只重试队首，后续任务绝不插队。
 */
export interface PendingSpawnEntry {
  key: string;
  arrivalSeq: number;
  nextRetryTick: number;
  enqueueTick: number;
  /** 尝试创建剩余执行流；返回 true 表示本项全部完成可出队。 */
  retry: (tick: number) => boolean;
}

export class PendingSpawnQueue {
  // 全局外部派生重试队列（方案 §3.3、§7.4.1）：按 arrivalSeq 升序排列，配合“只重试队首”规则保证晚到的派生请求绝不插队抢栈。
  private readonly items: PendingSpawnEntry[] = [];
  readonly retryIntervalTicks: number;

  constructor(retryIntervalTicks = 20) {
    // 重试周期默认 20 tick：避免栈资源不足时每 tick 都发起失败分配而放大内核开销与饥饿计数。
    this.retryIntervalTicks = retryIntervalTicks;
  }

  get size(): number {
    return this.items.length;
  }

  push(entry: Omit<PendingSpawnEntry, 'nextRetryTick'> & { nextRetryTick?: number }): void {
    // 补齐默认下次重试时刻：未指定 nextRetryTick 时设为入队时刻 + 重试间隔，让失败派生至少间隔一个完整周期后再试。
    const item: PendingSpawnEntry = {
      ...entry,
      nextRetryTick: entry.nextRetryTick ?? entry.enqueueTick + this.retryIntervalTicks,
    };
    // 按 arrivalSeq 升序插入到同等 arrivalSeq 既有元素之后（稳定 FIFO 次序）
    // 稳定有序插入：从尾部向前仅越过 arrivalSeq 严格更大的项，使同 arrivalSeq 的新项排在已有同序号项之后，维持 FIFO 公平。
    let pos = this.items.length;
    while (pos > 0 && (this.items[pos - 1]?.arrivalSeq ?? 0) > item.arrivalSeq) {
      pos -= 1;
    }
    this.items.splice(pos, 0, item);
  }

  peekHead(): PendingSpawnEntry | undefined {
    // peekHead 只读队首不弹出：供 Kernel 实现“每 20 tick 只尝试队首，成功才出队，失败原地顺延且后项不得越过”的严格队首调度。
    return this.items[0];
  }

  popHead(): PendingSpawnEntry | undefined {
    // 仅当队首对应的全部执行流都创建成功（retry 返回 true）时由调用方弹出队首。
    return this.items.shift();
  }

  entries(): readonly PendingSpawnEntry[] {
    // 返回只读视图供诊断查看当前排队快照，调用方不能通过该引用绕过排序规则修改队列。
    return this.items;
  }

  clear(): void {
    // 原地清空数组并保留同一数组引用，立即释放队列中缓存的重试闭包及其捕获上下文。
    this.items.length = 0;
  }
}
