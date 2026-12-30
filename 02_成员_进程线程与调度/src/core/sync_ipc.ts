/**
 * 同步与 IPC（设计 §3.5）：进程内互斥锁、计数信号量、有界消息队列等待者队列。
 * 锁/信号量键严格为 `${pid}:${name}`，跨进程同名键互不影响。
 */
import type { MutexRecord } from '../../../01_组长_架构与内核/src/core/types';

export interface SemaphoreRecord {
  count: number;
  waitQueue: string[];
}

export class SyncIpc {
  // 锁与信号量统一以 `${pid}:${name}` 为键（方案 §3.5）：进程内隔离命名空间，跨进程同名互不影响；queueWaiters 按队列名维护等待者标签列表。
  readonly mutexes = new Map<string, MutexRecord>();
  readonly semaphores = new Map<string, SemaphoreRecord>();
  readonly queueWaiters = new Map<string, string[]>();

  /** 非持有者 UNLOCK 被拒次数。 */
  // 分别累计非持有者解锁被拒次数（invalidLockOpCount）与执行流持锁退出产生的孤儿锁次数（abnormalLockExitCount），供指标层读取。
  invalidLockOpCount = 0;
  /** KSE 或 UCB 持锁退出产生的孤儿锁次数。 */
  abnormalLockExitCount = 0;

  static mutexKey(pid: number, name: string): string {
    return `${pid}:${name}`;
  }

  /** 非阻塞抢锁；失败把执行标签放入 FIFO 等待队列（ORPHANED 锁同样阻塞等待者）。 */
  lock(pid: number, name: string, tag: string): boolean {
    // 懒初始化锁记录：首次访问某进程内锁名时自动创建 FREE 表项，省去单独的初始化调用。
    const key = SyncIpc.mutexKey(pid, name);
    let record = this.mutexes.get(key);
    if (!record) {
      record = { mutexId: key, ownerTag: null, state: 'FREE', waitQueue: [] };
      this.mutexes.set(key, record);
    }
    // 仅 FREE 且无持有者才能立即加锁；ORPHANED 状态刻意不走此分支，使孤儿锁继续阻挡后续抢锁者（方案 §3.5 异常语义）。
    if (record.state === 'FREE' && record.ownerTag === null) {
      record.ownerTag = tag;
      record.state = 'HELD';
      return true;
    }
    // 抢锁失败入 FIFO 等待队列并去重：防止同一执行流在等待期间重复进入队列占据多个位置。
    if (!record.waitQueue.includes(tag)) record.waitQueue.push(tag);
    return false;
  }

  /**
   * 释放锁并直接移交队首等待者：
   *  - 非持有者返回 null（调用方计 invalidLockOpCount）；
   *  - waitQueue 非空：弹队首 w，ownerTag=w、状态保持 HELD；
   *  - 仅当 waitQueue 为空才 ownerTag=null、state='FREE'。
   */
  unlock(pid: number, name: string, tag: string): { next: string | null; mutexId: string } | null {
    // 解锁合法性校验：锁不存在、ownerTag 与调用者不符或锁已 ORPHANED 一律返回 null，绝不改动锁状态（调用方据此计非法解锁）。
    const key = SyncIpc.mutexKey(pid, name);
    const record = this.mutexes.get(key);
    if (!record || record.ownerTag !== tag || record.state === 'ORPHANED') return null;
    // 所有权直接移交而非释放后重抢：弹出队首等待者 w 后 ownerTag 立即变为 w 且状态保持 HELD，杜绝唤醒窗口期被第三者插队。
    const next = record.waitQueue.shift() ?? null;
    if (next !== null) {
      record.ownerTag = next;
      record.state = 'HELD';
    // 只有等待队列完全为空才把锁退回 FREE 并清 ownerTag；返回 next 供 syscall 层唤醒等待者并登记其 heldMutexIds。
    } else {
      record.ownerTag = null;
      record.state = 'FREE';
    }
    return { next, mutexId: record.mutexId };
  }

  semInit(pid: number, name: string, initialCount: number): void {
    // 信号量初始化幂等：已存在的信号量保留原 count 与 waitQueue，防止重复初始化覆盖正在使用的同步计数。
    const key = SyncIpc.mutexKey(pid, name);
    if (!this.semaphores.has(key)) this.semaphores.set(key, { count: Number.isFinite(initialCount) ? Math.max(0, Math.floor(initialCount)) : 0, waitQueue: [] });
  }

  /** SEM_WAIT：有许可立即减 1 成功；否则 FIFO 挂起返回 false。 */
  semWait(pid: number, name: string, tag: string): boolean {
    const key = SyncIpc.mutexKey(pid, name);
    // 未预先初始化的信号量默认 count=0；有剩余许可（count>0）时立即减 1 并返回 true 表示无需阻塞。
    const record = this.semaphores.get(key) ?? { count: 0, waitQueue: [] };
    this.semaphores.set(key, record);
    if (record.count > 0) {
      record.count -= 1;
      return true;
    }
    // 许可不足时不扣 count，将 tag 去重追加到 FIFO 队尾并返回 false，由调用方执行 BLOCKED 现场保存。
    if (!record.waitQueue.includes(tag)) record.waitQueue.push(tag);
    return false;
  }

  /** SEM_POST：队首非空直接移交许可（count 不变）并返回被唤醒者 tag；空队列才 count += 1。 */
  semPost(pid: number, name: string): string | null {
    const key = SyncIpc.mutexKey(pid, name);
    const record = this.semaphores.get(key) ?? { count: 0, waitQueue: [] };
    this.semaphores.set(key, record);
    // 许可移交不变量：队首有等待者时直接把许可交给它而 count 不变（消耗一个释放信号），无人等待时才 count+=1。
    const next = record.waitQueue.shift() ?? null;
    if (next === null) record.count += 1;
    return next;
  }

  getMutex(mutexId: string): MutexRecord | undefined {
    return this.mutexes.get(mutexId);
  }

  allMutexes(): MutexRecord[] {
    return [...this.mutexes.values()];
  }

  waitForQueue(name: string, tag: string): void {
    // POP_Q 空队列等待者按队列名维护 FIFO 且去重；出队唤醒后若列表清空则删除 Map 键，避免空列表常驻累积。
    const list = this.queueWaiters.get(name) ?? [];
    if (!list.includes(tag)) list.push(tag);
    this.queueWaiters.set(name, list);
  }

  dequeueQueueWaiter(name: string): string | undefined {
    const list = this.queueWaiters.get(name);
    if (!list || list.length === 0) return undefined;
    const tag = list.shift();
    if (list.length === 0) this.queueWaiters.delete(name);
    return tag;
  }

  /**
   * 执行流（KSE 或 UCB）退出清理：
   *  - heldMutexIds 非空：对应锁置 ORPHANED、ownerTag=null、waitQueue 原样保留（等待者继续阻塞不唤醒），
   *    每把孤儿锁累加 abnormalLockExitCount 并返回孤儿锁数量；
   *  - 从互斥锁等待队列、信号量与队列等待列表中移除自身 tag（防止退出者残留队首导致后续 unlock 把锁移交给死标签造成锁丢失）；
   *    清空传入的 heldMutexIds。
   */
  exit(tag: string, heldMutexIds: Set<string>): number {
    let orphaned = 0;
    // 执行流退出清扫：仅处理本执行流确为 ownerTag 的锁，置 ORPHANED、ownerTag=null 并保留原 waitQueue 不唤醒（方案 §3.5 孤儿锁规则）。
    for (const mutexId of heldMutexIds) {
      const record = this.mutexes.get(mutexId);
      if (record && record.ownerTag === tag) {
        record.ownerTag = null;
        // ORPHANED 后锁不可再被 lock() 获取也不可被 unlock() 释放，形成永久占用态以暴露持锁退出缺陷并累加异常计数。
        record.state = 'ORPHANED';
        orphaned += 1;
      }
    }
    // 清空入参持锁集合；随后从所有互斥锁等待队列、信号量等待队列和队列等待表中剔除自身 tag。
    // 注意：剔出互斥锁 waitQueue 的只是“尚未拿到锁的排队标签”，已持有锁集合里的 ORPHANED 表项绝不清理（其存活等待者仍继续阻塞）。
    heldMutexIds.clear();
    this.abnormalLockExitCount += orphaned;

    for (const record of this.mutexes.values()) {
      const idx = record.waitQueue.indexOf(tag);
      if (idx >= 0) record.waitQueue.splice(idx, 1);
    }
    for (const record of this.semaphores.values()) {
      const idx = record.waitQueue.indexOf(tag);
      if (idx >= 0) record.waitQueue.splice(idx, 1);
    }
    // 边遍历边删空键在此安全：删除的是当前已处理的键，Map 迭代器只前进到下一个未访问键，不会跳项。
    for (const [name, list] of this.queueWaiters.entries()) {
      const idx = list.indexOf(tag);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) this.queueWaiters.delete(name);
    }
    return orphaned;
  }

  /** 进程整体退出：仅清理 `${pid}:` 前缀的锁与信号量表项，绝不触碰其它进程同名项。 */
  releaseProcessSync(pid: number): void {
    // 进程整体退出只清理本进程 `${pid}:` 前缀的锁与信号量，绝不误删其他进程的同名资源；先拷贝键数组再删除保证遍历安全。
    const prefix = `${pid}:`;
    for (const key of [...this.mutexes.keys()]) {
      if (key.startsWith(prefix)) this.mutexes.delete(key);
    }
    for (const key of [...this.semaphores.keys()]) {
      if (key.startsWith(prefix)) this.semaphores.delete(key);
    }
  }

  clear(): void {
    // 场景重载/重置时清空全部同步表与异常计数，保证跨场景状态完全隔离。
    this.mutexes.clear();
    this.semaphores.clear();
    this.queueWaiters.clear();
    this.invalidLockOpCount = 0;
    this.abnormalLockExitCount = 0;
  }
}
