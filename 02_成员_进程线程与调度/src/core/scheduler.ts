/**
 * 两级调度的第一级：KSE 调度器（设计 §3.2.2 / §3.2.3）。
 * 仅支持 RR（时间片轮转）与 PRIORITY（数值小者优先 + 优先级抢占，同优先级内 RR），严禁 MLFQ。
 */
import type { KSE } from '../../../01_组长_架构与内核/src/core/types';

export type SchedulerAlgorithm = 'RR' | 'PRIORITY';

export class Scheduler {
  cpuCount: number;
  quantumTicks: number;
  algorithm: SchedulerAlgorithm;
  // contextSwitchCount 只累计第一级 KSE 真实上下文切换（不含 ULT/Fiber 二级切换），由本类内部统一维护口径。
  contextSwitchCount = 0;

  /** 每核当前绑定的 KSE 与最近一次占用该核的 KSE（用于区分真正切换与单任务重排）。 */
  // cpuCurrent 记录各核当前占用 KSE，lastKseOnCpu 记录各核最近占用者；用两者区分“同任务继续跑”与“真实换人”。
  private readonly cpuCurrent: Array<number | null> = [];
  private readonly lastKseOnCpu: Array<number | null> = [];
  // yieldNoSwitchCpu 标记刚执行用户主动让出的核：按方案约定该次紧接的换人不计内核切换次数、也不产生 +3 切换债务。
  private readonly yieldNoSwitchCpu = new Set<number>();

  // rrQueue 服务 RR；prioQueues 按优先级数值分桶服务 PRIORITY；queuedSet 作为去重不变量，保证同一 KSE 至多在一个就绪位置。
  private readonly rrQueue: number[] = [];
  private readonly prioQueues = new Map<number, number[]>();
  private readonly queuedSet = new Set<number>();

  constructor(cpuCount = 4, quantumTicks = 20, algorithm: SchedulerAlgorithm = 'RR') {
    // 核数与时间片向下取整并钳制至少为 1，防止 0 核导致永远无法调度或 0 时间片导致同 tick 死循环。
    this.cpuCount = Math.max(1, Math.floor(cpuCount));
    this.quantumTicks = Math.max(1, Math.floor(quantumTicks));
    this.algorithm = algorithm;
    for (let i = 0; i < this.cpuCount; i += 1) {
      this.cpuCurrent.push(null);
      this.lastKseOnCpu.push(null);
    }
  }

  setAlgorithm(algorithm: SchedulerAlgorithm): void {
    // 算法热切换后清空旧就绪索引，下一轮 scheduleDetailed 会从当前全部 READY KSE 重建新结构队列，避免旧顺序残留。
    this.algorithm = algorithm;
    this.rebuildQueuesFromReady();
  }

  setCpuCount(count: number): void {
    // 缩容时清空被裁核槽位的当前与历史占用记录（仍在跑的 KSE 会在下次调度入口被重新安置）；扩容补空槽。
    const next = Math.max(1, Math.floor(count));
    for (let i = next; i < this.cpuCurrent.length; i += 1) {
      this.cpuCurrent[i] = null;
      this.lastKseOnCpu[i] = null;
    }
    while (this.cpuCurrent.length < next) {
      this.cpuCurrent.push(null);
      this.lastKseOnCpu.push(null);
    }
    this.cpuCount = next;
  }

  /** 将 KSE 加入就绪队列尾部（若尚未入队且当前不在核上）。 */
  enqueue(kse: KSE): void {
    // 入队门禁：仅 READY、非世界直驱且尚未入队的 KSE 可入；已绑定在某 CPU 槽位上的 KSE 也拒绝重复入队，保持在核集合与就绪集合互斥。
    if (kse.state !== 'READY' || kse.worldDriven || this.queuedSet.has(kse.kseId)) return;
    if (this.cpuCurrent.includes(kse.kseId)) return;
    this.queuedSet.add(kse.kseId);
    // RR 统一放入单队列尾部；PRIORITY 放入 kse.priority 对应桶尾部，使同优先级内维持先来先服务。
    if (this.algorithm === 'RR') {
      this.rrQueue.push(kse.kseId);
      return;
    }
    const list = this.prioQueues.get(kse.priority) ?? [];
    list.push(kse.kseId);
    this.prioQueues.set(kse.priority, list);
  }

  /** 时间片耗尽或主动让出后重排至队尾（不自带上下文切换计数，切换在下一次选人时判定）。 */
  requeueTail(kse: KSE): void {
    // 先从核槽位移除再分流：终止、阻塞或世界直驱 KSE 只复位 cpuId 不回就绪队列；存活普通 KSE 转 READY 并排到队尾。
    this.detachFromCpu(kse.kseId);
    if (kse.state === 'TERMINATED' || kse.state === 'BLOCKED' || kse.worldDriven) {
      kse.cpuId = -1;
      return;
    }
    // 此处不增加 contextSwitchCount：让出/时间片耗尽只改变排队位置，是否真实切换推迟到下一次实际选人才判定。
    kse.state = 'READY';
    kse.cpuId = -1;
    if (!this.queuedSet.has(kse.kseId)) {
      this.queuedSet.add(kse.kseId);
      if (this.algorithm === 'RR') {
        this.rrQueue.push(kse.kseId);
      } else {
        const list = this.prioQueues.get(kse.priority) ?? [];
        list.push(kse.kseId);
        this.prioQueues.set(kse.priority, list);
      }
    }
  }

  /** 标记本次让出属于 KSE yieldUser：紧接着切到下一个 KSE 时不计内核切换与切换债务。 */
  noteYield(kse: KSE): void {
    // yieldUser 主动让出：记录当前核享受“免计切换”豁免并立即清零剩余时间片，促使其马上让出核给下一个就绪 KSE。
    if (kse.cpuId >= 0) this.yieldNoSwitchCpu.add(kse.cpuId);
    kse.remainingQuantumTicks = 0;
  }

  /** 从 CPU 槽位移除 KSE（阻塞/退出/挂起时调用），不写 state。 */
  removeFromCpu(kseId: number): void {
    // 阻塞、挂起或退出时使用：同时摘除 CPU 槽位占用与就绪队列项，但刻意不修改 kse.state（五态迁移由调用方掌控）。
    this.detachFromCpu(kseId);
    this.removeFromReady(kseId);
  }

  blockOrRemove(kse: KSE): void {
    this.removeFromCpu(kse.kseId);
    kse.cpuId = -1;
  }

  /** 唤醒一个 KSE 使其可再次被调度。 */
  wake(kse: KSE): void {
    // 终态与世界直驱 KSE 禁止被常规唤醒；唤醒会把 KSE 复位为 READY、清阻塞原因与到期 tick 后挂到就绪队尾。
    if (kse.state === 'TERMINATED' || kse.worldDriven) return;
    this.detachFromCpu(kse.kseId);
    kse.state = 'READY';
    kse.blockReason = null;
    kse.blockUntilTick = -1;
    kse.cpuId = -1;
    this.enqueue(kse);
  }

  wakeExpired(kses: readonly KSE[], tick: number): void {
    for (const kse of kses) {
      // 定时唤醒只针对 SLEEP 且 blockUntilTick 为正并已到期者；blockUntilTick=-1 或 <=0 的阻塞必须等待对应同步/IO 事件唤醒。
      if (kse.worldDriven || kse.state !== 'BLOCKED' || kse.blockUntilTick === -1 || kse.blockUntilTick <= 0) continue;
      if (kse.blockReason === 'SLEEP' && kse.blockUntilTick <= tick) this.wake(kse);
    }
  }

  /** 外部时间推进接口：仅清理剩余预算耗尽仍处于 RUNNING 的 KSE，不重复扣减预算。 */
  tick(kses: readonly KSE[]): void {
    // 外部兼容 tick 接口：不重复扣减预算（预算由主执行循环按实际运行扣），仅清理剩余时间片耗尽仍处于 RUNNING 的 KSE。
    for (const kse of kses) {
      if (kse.state === 'RUNNING' && kse.remainingQuantumTicks <= 0) this.requeueTail(kse);
    }
  }

  /**
   * 本 tick 调度入口：返回最多 cpuCount 个 RUNNING KSE（按 cpuId 升序）。
   */
  schedule(kses: readonly KSE[]): KSE[] {
    return this.scheduleDetailed(kses).selected;
  }

  /**
   * 详细调度结果：selected 为各核本 tick 运行 KSE，switchedIn 为本 tick 发生真实上下文切换而切入的 KSE
   * （仅 switchedIn 中的 KSE 由 Kernel 记 +3 切换债务与 kernelDebtTicksTotal += 3）。
   */
  scheduleDetailed(kses: readonly KSE[]): { selected: KSE[]; switchedIn: KSE[] } {
    // 建立 id 索引加速槽位查询；同时把已终止、已阻塞或世界直驱的 KSE 从调度器槽位和就绪队列中强制清出。
    const byId = new Map<number, KSE>();
    for (const kse of kses) {
      byId.set(kse.kseId, kse);
      if (kse.worldDriven || kse.state === 'TERMINATED' || kse.state === 'BLOCKED') {
        this.blockOrRemove(kse);
      }
    }
    this.ensureCapacity();

    // 已在核上但状态非 RUNNING 的槽位释放；外部直接置 RUNNING 但未登记的 KSE 纳入槽位。
    // 槽位一致性自检：槽位上的 KSE 若已非 RUNNING 或转为世界直驱，立即释放槽位并复位其 cpuId，消除外部直接改状态造成的脏占用。
    for (let c = 0; c < this.cpuCount; c += 1) {
      const curId = this.cpuCurrent[c] ?? null;
      if (curId !== null) {
        const cur = byId.get(curId);
        if (!cur || cur.state !== 'RUNNING' || cur.worldDriven) {
          this.cpuCurrent[c] = null;
          if (cur && cur.cpuId === c) cur.cpuId = -1;
        }
      }
    }
    // 兜底收编：把所有外部直接置为 READY 但未登记入队的非世界直驱 KSE 补入就绪队列，保证不漏调。
    for (const kse of kses) {
      if (kse.state === 'READY' && !kse.worldDriven) this.enqueue(kse);
    }

    // PRIORITY 抢占：存在更高优先级（数值更小）READY KSE 时抢占低优先级运行槽位。
    if (this.algorithm === 'PRIORITY') {
      // PRIORITY 抢占规则（方案 §3.2.2）：优先级数值越小越优先；就绪最高优先级严格小于某核当前运行者时抢占该核。
      const bestReady = this.bestReadyPriority(byId);
      if (bestReady !== null) {
        for (let c = 0; c < this.cpuCount; c += 1) {
          const curId = this.cpuCurrent[c] ?? null;
          if (curId === null) continue;
          const cur = byId.get(curId);
          if (cur && cur.state === 'RUNNING' && bestReady < cur.priority) {
            // 抢占直接释放槽位并让被抢占者回就绪队列，下一次选人按真实切换记账
            // 抢占前先记下 lastKseOnCpu 再回队尾，使随后切入高优先级者被正确判定为真实切换；被抢占者保留原优先级次序回同优先级桶尾。
            this.lastKseOnCpu[c] = cur.kseId;
            this.requeueTail(cur);
            // 抢占必须计切换：清掉该核可能残留的 yield 免计标记，防止高优先级抢占被错误豁免债务。
            this.yieldNoSwitchCpu.delete(c);
          }
        }
      }
    }

    const switchedIn: KSE[] = [];
    for (let c = 0; c < this.cpuCount; c += 1) {
      // 逐核填空：本 tick 槽位已有合法 RUNNING 占用者则保持不动，实现时间片内的跨 tick 连续执行。
      if ((this.cpuCurrent[c] ?? null) !== null) continue;
      // 空槽位从就绪队列弹下一个候选；若返回 null 说明系统已无就绪任务，剩余空核一并闲置退出循环。
      const nextId = this.popNext(byId);
      if (nextId === null) break;
      const next = byId.get(nextId);
      if (!next) continue;
      // 真实切换三要素（方案 §3.2.2）：该核此前有占用者、前后占用者 kseId 不同、且本次换人未被 yieldUser 豁免标记命中。
      const prevOnCpu = this.lastKseOnCpu[c] ?? null;
      const yieldSuppressed = this.yieldNoSwitchCpu.delete(c);
      const realSwitch = prevOnCpu !== null && prevOnCpu !== next.kseId && !yieldSuppressed;
      if (realSwitch) {
        // 真实切换累计 contextSwitchCount 并把切入者放入 switchedIn，由 Kernel 据此统一累加 +3 内核债务与全局债务总账。
        this.contextSwitchCount += 1;
        switchedIn.push(next);
      }
      // 时间片重置条件：发生真实切换或原剩余预算已耗尽时补满 quantumTicks；未发生真实切换的续跑保留剩余预算。
      if (realSwitch || next.remainingQuantumTicks <= 0) {
        next.remainingQuantumTicks = this.quantumTicks;
      }
      // 迁移 KSE 状态为 RUNNING 并落座核槽位，同步更新 cpuCurrent 与 lastKseOnCpu，为下一 tick 判断是否换人留存依据。
      next.state = 'RUNNING';
      next.cpuId = c;
      this.cpuCurrent[c] = next.kseId;
      this.lastKseOnCpu[c] = next.kseId;
    }

    const selected: KSE[] = [];
    // 按核号升序收集全部 RUNNING 占用者并排序，保证多核本 tick 的执行序列严格确定、不受传入数组顺序干扰。
    for (let c = 0; c < this.cpuCount; c += 1) {
      const id = this.cpuCurrent[c] ?? null;
      if (id === null) continue;
      const kse = byId.get(id);
      if (kse && kse.state === 'RUNNING') selected.push(kse);
    }
    selected.sort((a, b) => (a.cpuId - b.cpuId) || (a.kseId - b.kseId));
    return { selected, switchedIn };
  }

  // 遍历所有核槽位移除目标 kseId：只清 cpuCurrent 不动 lastKseOnCpu，因为下一任选人仍需与上一占用者比较以判定切换。
  private detachFromCpu(kseId: number): void {
    for (let c = 0; c < this.cpuCurrent.length; c += 1) {
      if (this.cpuCurrent[c] === kseId) this.cpuCurrent[c] = null;
    }
  }

  // 先删去重集合 queuedSet，仅当确实删到元素时才从 RR 队列与各优先级桶 splice 移除，保持容器与索引同步。
  private removeFromReady(kseId: number): void {
    if (!this.queuedSet.delete(kseId)) return;
    const rrIdx = this.rrQueue.indexOf(kseId);
    if (rrIdx >= 0) this.rrQueue.splice(rrIdx, 1);
    for (const list of this.prioQueues.values()) {
      const idx = list.indexOf(kseId);
      if (idx >= 0) list.splice(idx, 1);
    }
  }

  // 仅清空队列容器与去重集，不修改任何 KSE 的 state；调度入口会自动把 READY KSE 重新装进来。
  private rebuildQueuesFromReady(): void {
    this.rrQueue.length = 0;
    this.prioQueues.clear();
    this.queuedSet.clear();
  }

  private ensureCapacity(): void {
    while (this.cpuCurrent.length < this.cpuCount) {
      this.cpuCurrent.push(null);
      this.lastKseOnCpu.push(null);
    }
  }

  // 只统计桶内确实存在“READY 且非世界直驱”成员的优先级数值，避免残留空桶触发对低优先级运行者的虚假抢占。
  private bestReadyPriority(byId: Map<number, KSE>): number | null {
    let best: number | null = null;
    for (const [prio, list] of this.prioQueues.entries()) {
      if (!list.some((id) => {
        const k = byId.get(id);
        return k !== undefined && k.state === 'READY' && !k.worldDriven;
      })) continue;
      if (best === null || prio < best) best = prio;
    }
    return best;
  }

  // 两轮尝试：首轮弹不到人时把尚未登记的 READY KSE 兜底补入队列再弹一次；仍无则确定系统当前无可调度就绪任务。
  private popNext(byId: Map<number, KSE>): number | null {
    // 每轮先尝试弹出队列，再补齐未登记的 READY KSE；最多两轮必得结果或确定无就绪任务
    for (let pass = 0; pass < 2; pass += 1) {
      const popped = this.popFromQueuesOnce(byId);
      if (popped !== null) return popped;
      if (pass === 0) {
        for (const kse of byId.values()) {
          if (kse.state === 'READY' && !kse.worldDriven && !this.queuedSet.has(kse.kseId) && !this.cpuCurrent.includes(kse.kseId)) {
            this.enqueue(kse);
          }
        }
      }
    }
    return null;
  }

  // RR 直接 shift 队首；PRIORITY 按数值升序扫桶、桶内 shift；弹出即释放 queuedSet，遇到状态已非 READY 的过期项直接跳过继续找。
  private popFromQueuesOnce(byId: Map<number, KSE>): number | null {
    if (this.algorithm === 'RR') {
      while (this.rrQueue.length > 0) {
        const id = this.rrQueue.shift() as number;
        this.queuedSet.delete(id);
        const kse = byId.get(id);
        if (kse && kse.state === 'READY' && !kse.worldDriven) return id;
      }
      return null;
    }
    const prios = [...this.prioQueues.keys()].sort((a, b) => a - b);
    for (const prio of prios) {
      const list = this.prioQueues.get(prio) ?? [];
      while (list.length > 0) {
        const id = list.shift() as number;
        this.queuedSet.delete(id);
        const kse = byId.get(id);
        if (kse && kse.state === 'READY' && !kse.worldDriven) return id;
      }
    }
    return null;
  }
}
