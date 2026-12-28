/**
 * 进程内 ULT/Fiber 二级调度器。
 *
 * ULT 和 Fiber 不被虚拟 CPU 直接调度，而是由绑定的 KSE 选择。
 * 每次只返回一个 READY UCB，按优先级和 utid 固定裁决。
 */
import type { KSE, UCB } from './types';

export class UltDispatcher {
  next(boundKseId: number, ucbs: UCB[]): UCB | undefined {
    // ULT/Fiber 只从指定载体的 READY 集合中选择执行流。
    return ucbs
      .filter((ucb) => ucb.boundKseId === boundKseId && ucb.state === 'READY')
      .sort((a, b) => a.priority - b.priority || a.utid - b.utid)[0];
  }

  blockCarrier(kse: KSE, ucb: UCB, reason: KSE['blockReason'], untilTick = 0): void {
    // 内核阻塞型 syscall 需要同时记录 UCB 和宿主 KSE 的归属。
    ucb.state = 'BLOCKED';
    ucb.blockReason = reason;
    ucb.blockUntilTick = untilTick;
    ucb.carrierBlockedCascade = true;
    kse.state = 'BLOCKED';
    kse.blockReason = reason;
    kse.blockedOnBehalfOfUtid = ucb.utid;
    kse.blockUntilTick = untilTick;
  }

  wakeCarrier(kse: KSE, ucb: UCB): void {
    // 唤醒时清除连带阻塞字段，恢复到确定性的 READY 状态。
    ucb.state = 'READY';
    ucb.blockReason = null;
    ucb.blockUntilTick = 0;
    ucb.carrierBlockedCascade = false;
    kse.state = 'READY';
    kse.blockReason = null;
    kse.blockedOnBehalfOfUtid = null;
    kse.blockUntilTick = 0;
  }
}
