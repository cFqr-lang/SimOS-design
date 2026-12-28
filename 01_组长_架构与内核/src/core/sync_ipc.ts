/**
 * 互斥锁、计数信号量和全局 FIFO 队列。
 *
 * 所有等待队列都使用数组保持 FIFO，唤醒规则只依赖入队顺序。
 * 共享块的所有权转移由 MemoryManager 完成，本模块只维护等待关系。
 */
import type { MutexRecord } from './types';

export class SyncIpc {
  private readonly mutexes = new Map<string, MutexRecord>();
  private readonly semaphores = new Map<string, number>();
  private readonly queues = new Map<string, number[]>();

  lock(pid: number, name: string, tag: string): boolean {
    // 锁键带 pid，保证同名锁只在同一进程内互斥。
    const id = pid + ':' + name;
    const record = this.mutexes.get(id) ?? { mutexId: id, ownerTag: null, state: 'FREE', waitQueue: [] };
    // 空闲锁立即授予当前调用者。
    if (record.ownerTag === null) {
      record.ownerTag = tag; record.state = 'HELD'; this.mutexes.set(id, record); return true;
    }
    // 同一执行流最多进入一次等待队列，防止重复阻塞产生重复唤醒。
    if (!record.waitQueue.includes(tag)) record.waitQueue.push(tag);
    this.mutexes.set(id, record);
    return false;
  }

  unlock(pid: number, name: string, tag: string): string | null {
    // 只有 ownerTag 匹配才允许解锁，解锁时直接授予 FIFO 队首。
    const id = pid + ':' + name;
    const record = this.mutexes.get(id);
    if (!record || record.ownerTag !== tag) return null;
    const next = record.waitQueue.shift() ?? null;
    record.ownerTag = next;
    record.state = next ? 'HELD' : 'FREE';
    this.mutexes.set(id, record);
    return next;
  }

  semWait(pid: number, name: string): boolean {
    // 信号量不足时返回 false，由 Kernel 决定阻塞当前执行流。
    const id = pid + ':' + name;
    const value = this.semaphores.get(id) ?? 0;
    if (value <= 0) return false;
    this.semaphores.set(id, value - 1);
    return true;
  }

  semPost(pid: number, name: string): void {
    // post 只增加计数，等待者唤醒由上层调度器处理。
    const id = pid + ':' + name;
    this.semaphores.set(id, (this.semaphores.get(id) ?? 0) + 1);
  }

  push(queueName: string, blockId: number): void {
    // 全局命名队列按入队顺序保存句柄整数。
    const queue = this.queues.get(queueName) ?? [];
    queue.push(blockId);
    this.queues.set(queueName, queue);
  }

  pop(queueName: string): number | null {
    // 空队列返回 null，调用方把它转换为 QUEUE_WAIT pending 状态。
    const queue = this.queues.get(queueName);
    if (!queue || queue.length === 0) return null;
    return queue.shift() ?? null;
  }

  drain(queueName: string): number[] {
    const queue = this.queues.get(queueName) ?? [];
    this.queues.delete(queueName);
    return queue;
  }
}
