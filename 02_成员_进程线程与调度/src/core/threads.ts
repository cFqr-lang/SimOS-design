/**
 * KSE 与 UCB 的线程实体表（设计 §3.2）。
 * 所有执行流编号为安全正整数，logicalTaskOrdinal = arrivalSeq * 1048576 + spawnOrdinalWithinTask。
 */
import { mixLogicalSeed } from '../../../01_组长_架构与内核/src/core/prng';
import type {
  ExecContext, KSE, UCB, PCB,
} from '../../../01_组长_架构与内核/src/core/types';

export function newContext(
  seed: number, arrivalSeq: number, spawnOrdinal: number, defaultFunc = 'main',
): ExecContext {
  return {
    // 逻辑任务序号编码公式：1048576 = 2^20 为每个到达批次的子流序号预留位宽，保证不同 arrivalSeq 的任务序号不碰撞且可整除反推批次。
    logicalTaskOrdinal: arrivalSeq * 1048576 + spawnOrdinal,
    // 用 (根种子, arrivalSeq, spawnOrdinal) 派生各执行流独立的确定性随机状态，避免共享随机序列使执行结果随调度交错顺序漂移。
    rngState: mixLogicalSeed(seed, arrivalSeq, spawnOrdinal),
    currentFunc: defaultFunc,
    // pc 从 0 开始，调用栈、局部变量与站点调用次数表均为执行流私有，支撑阻塞现场保存与按站点调用序号的寿命预测查询。
    pc: 0,
    callFrames: [],
    localVars: new Map<string, number>(),
    siteCallCounts: new Map<string, number>(),
    // currentAllocRefTick 仅在 MALLOC 首次发起时锁定参考时刻（重试不刷新）；pendingOp=null 表示当前无未完成异步或重试操作。
    currentAllocRefTick: 0,
    pendingOp: null,
    nextOpSeq: 0,
    lastSyscallResult: 0,
  };
}

export class ThreadTable {
  // KSE 与 UCB 分表管理：KSE 是第一级内核调度的直接对象，UCB 必须依附 boundKseId 指定的载体 KSE 间接获得运行机会。
  private readonly kses = new Map<number, KSE>();
  private readonly ucbs = new Map<number, UCB>();
  // kseId 与 utid 均从 1 单调递增不复用，使 0 能安全充当“未分配栈块”的哨兵值。
  private nextKseId = 1;
  private nextUtid = 1;

  createKse(
    pcb: PCB,
    model: KSE['model'],
    seed: number,
    arrivalSeq = 0,
    spawnOrdinal = 0,
    scriptFunc = 'main',
    userStackBlockId = 0,
    kernelStackBlockId = 0,
  ): KSE {
    // 分配全局唯一 kseId；新建 KSE 初态 READY、cpuId=-1 表示已就绪但尚未绑定物理/虚拟核槽位。
    const kseId = this.nextKseId++;
    const kse: KSE = {
      kseId,
      pid: pcb.pid,
      model,
      priority: pcb.priority,
      state: 'READY',
      cpuId: -1,
      blockReason: null,
      // blockUntilTick=-1 是非定时阻塞哨兵（锁、IO、队列等只能事件唤醒）；只有大于 0 的值才参与 SLEEP 到期唤醒判断。
      blockUntilTick: -1,
      waitingMutexId: null,
      // 初始剩余时间片为 0，首次被调度选中时由调度器补满 quantumTicks；内核债务初值置 0 交由上层按模型注入。
      remainingQuantumTicks: 0,
      kernelDebtTicks: 0,
      // heldMutexIds 跟踪本 KSE 持有的锁键用于退出孤儿锁清理；栈块号先写入构造参数，后续由分配结果回填。
      heldMutexIds: new Set<string>(),
      kernelStackBlockId,
      userStackBlockId,
      execContext: newContext(seed, arrivalSeq, spawnOrdinal, scriptFunc),
      // worldDriven 标识是否交由世界层固定计划直接驱动；置 true 后第一级调度器彻底跳过该 KSE。
      worldDriven: false,
      // 二级调度代理标记：非空表示宿主 KSE 正替该 utid 的 UCB 承担内核阻塞，宿主恢复运行后须优先选中它完成收尾。
      blockedOnBehalfOfUtid: null,
      ultDispatcherPid: null,
    };
    // 同步写入全局 KSE 表与所属 PCB.kseIds，保持“全局按 id 查”与“按进程查子流”双向索引一致。
    this.kses.set(kseId, kse);
    pcb.kseIds.push(kseId);
    return kse;
  }

  createUcb(
    pid: number, boundKseId: number, model: 'ULT' | 'FIBER', seed: number,
    arrivalSeq = 0, spawnOrdinal = 0, scriptFunc = 'main', userStackBlockId = 0, priority = 5,
  ): UCB {
    // 分配全局唯一 utid；boundKseId 在创建时绑定且终身不变（静态二级映射，LWP 与 ULT 均不迁移载体）。
    const utid = this.nextUtid++;
    const ucb: UCB = {
      utid,
      pid,
      boundKseId,
      model,
      // UCB 五态独立于载体 KSE 演化；carrierBlockedCascade 初始为 false，专门标记因宿主内核阻塞而被动停滞的 READY 状态。
      state: 'READY',
      blockReason: null,
      blockUntilTick: -1,
      priority,
      heldMutexIds: new Set<string>(),
      execContext: newContext(seed, arrivalSeq, spawnOrdinal, scriptFunc),
      userStackBlockId,
      carrierBlockedCascade: false,
    };
    this.ucbs.set(utid, ucb);
    return ucb;
  }

  getKse(kseId: number): KSE | undefined {
    return this.kses.get(kseId);
  }

  getUcb(utid: number): UCB | undefined {
    return this.ucbs.get(utid);
  }

  // 按 pid 过滤并按 kseId 升序返回新数组，保证状态聚合与退出的处理次序不受 Map 插入先后影响。
  byPid(pid: number): KSE[] {
    return [...this.kses.values()].filter((kse) => kse.pid === pid).sort((a, b) => a.kseId - b.kseId);
  }

  ucbsByPid(pid: number): UCB[] {
    return [...this.ucbs.values()].filter((ucb) => ucb.pid === pid).sort((a, b) => a.utid - b.utid);
  }

  // 默认排除 TERMINATED 的 UCB，防止已退出流参与载体轮转或连带阻塞统计；显式传 true 才用于全量审计。
  ucbsByCarrier(kseId: number, includeTerminated = false): UCB[] {
    return [...this.ucbs.values()]
      .filter((ucb) => ucb.boundKseId === kseId && (includeTerminated || ucb.state !== 'TERMINATED'))
      .sort((a, b) => a.utid - b.utid);
  }

  allKses(): KSE[] {
    return [...this.kses.values()].sort((a, b) => a.kseId - b.kseId);
  }

  allUcbs(): UCB[] {
    return [...this.ucbs.values()].sort((a, b) => a.utid - b.utid);
  }

  // 仅统计未终止 UCB 数量，为活跃二级线程指标提供准确口径。
  liveUcbCount(): number {
    let count = 0;
    for (const ucb of this.ucbs.values()) if (ucb.state !== 'TERMINATED') count += 1;
    return count;
  }

  terminateKse(kseId: number): void {
    // 幂等终止：置 TERMINATED 同时清 cpuId、阻塞原因、等待锁 id 与剩余时间片，杜绝残留定时唤醒或残留核占用；栈与锁资源由 Kernel 先行回收。
    const kse = this.kses.get(kseId);
    if (!kse) return;
    kse.state = 'TERMINATED';
    kse.cpuId = -1;
    kse.blockReason = null;
    kse.blockUntilTick = -1;
    kse.waitingMutexId = null;
    kse.remainingQuantumTicks = 0;
  }

  terminateUcb(utid: number): void {
    // 幂等终止 UCB：清阻塞字段与连带停滞标记，保留实体对象供快照审计，但不再参与 UltDispatcher 的选择。
    const ucb = this.ucbs.get(utid);
    if (!ucb) return;
    ucb.state = 'TERMINATED';
    ucb.blockReason = null;
    ucb.blockUntilTick = -1;
    ucb.carrierBlockedCascade = false;
  }
}
