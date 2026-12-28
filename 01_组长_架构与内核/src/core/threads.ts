/**
 * KSE/UCB 生命周期管理。
 *
 * KSE 是内核调度器可见的实体，UCB 是 ULT/Fiber 的用户级执行流。
 * 这里只建立确定性 ID 和执行上下文，真正的栈分配通过 Kernel 注入的回调完成。
 */
import type { ExecContext, KSE, PCB, TaskState, ThreadModel, UCB } from './types';
import { mixLogicalSeed } from './prng';

function newContext(seed: number, func = 'main'): ExecContext {
  // 每个执行流拥有独立局部变量、调用栈和随机状态。
  return { pc: 0, currentFunc: func, localVars: new Map(), callFrames: [], pendingOp: null, nextOpSeq: 0, lastSyscallResult: 0, rngState: seed >>> 0 };
}

export class ThreadTable {
  private nextKseId = 1;
  private nextUtid = 1;
  private readonly kses = new Map<number, KSE>();
  private readonly ucbs = new Map<number, UCB>();

  createKse(pcb: PCB, model: KSE['model'], seed: number, priority = pcb.priority): KSE {
    // KSE ID 单调递增，保证调度平局裁决稳定。
    const kse: KSE = {
      kseId: this.nextKseId++, pid: pcb.pid, model, state: 'READY', priority, cpuId: -1,
      remainingQuantumTicks: 0, kernelDebtTicks: 0, blockReason: null, blockUntilTick: 0,
      blockedOnBehalfOfUtid: null, waitingMutexId: null, heldMutexIds: new Set(),
      kernelStackBlockId: 0, userStackBlockId: 0, execContext: newContext(mixLogicalSeed(seed, this.nextKseId), 'main'),
      ultDispatcherPid: null,
    };
    // 先写线程表，再把 ID 挂到 PCB，避免出现悬挂引用。
    this.kses.set(kse.kseId, kse);
    pcb.kseIds.push(kse.kseId);
    return kse;
  }

  createUcb(pcb: PCB, model: UCB['model'], boundKseId: number, seed: number, priority = pcb.priority): UCB {
    // UCB 绑定固定 KSE，静态 M:N 映射不会在运行时偷偷迁移。
    const ucb: UCB = {
      utid: this.nextUtid++, pid: pcb.pid, model, boundKseId, state: 'READY',
      blockReason: null, blockUntilTick: 0, priority, heldMutexIds: new Set(),
      userStackBlockId: 0, execContext: newContext(mixLogicalSeed(seed, this.nextUtid), 'main'),
      carrierBlockedCascade: false,
    };
    this.ucbs.set(ucb.utid, ucb);
    return ucb;
  }

  getKse(id: number): KSE | undefined { return this.kses.get(id); }
  getUcb(id: number): UCB | undefined { return this.ucbs.get(id); }
  allKses(): KSE[] { return Array.from(this.kses.values()).sort((a, b) => a.kseId - b.kseId); }
  allUcbs(): UCB[] { return Array.from(this.ucbs.values()).sort((a, b) => a.utid - b.utid); }

  terminateKse(id: number): void {
    // 退出时从 CPU 核移除，但保留对象供审计和快照查看。
    const kse = this.kses.get(id);
    if (kse) { kse.state = 'TERMINATED'; kse.cpuId = -1; }
  }

  terminateUcb(id: number): void {
    // UCB 终止后不再进入 UltDispatcher 的 READY 候选。
    const ucb = this.ucbs.get(id);
    if (ucb) ucb.state = 'TERMINATED';
  }

  byPid(pid: number): { kses: KSE[]; ucbs: UCB[] } {
    return { kses: this.allKses().filter((kse) => kse.pid === pid), ucbs: this.allUcbs().filter((ucb) => ucb.pid === pid) };
  }
}
