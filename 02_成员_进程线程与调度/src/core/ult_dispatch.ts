/**
 * 第二级调度：ULT / LWP UCB / Fiber 载体管理（设计 §3.2.1 / §3.2.3）。
 *
 *  - ULT：宿主 KSE 获得预算时优先做 blockedOnBehalfOfUtid 收尾，否则按 5 tick 子时间片轮转 READY UCB；
 *  - LWP（M:N）：UCB 静态绑定在 LWP 载体 KSE（boundKseId 永不迁移），绑定 LWP 阻塞只连带停滞绑定它的 UCB；
 *  - Fiber：永不定时抢占、0 用户栈，仅主动 YIELD、阻塞或终止才切换。
 */
import type { KSE, UCB } from '../../../01_组长_架构与内核/src/core/types';

// ULT 用户级子时间片固定为 5 tick（方案 §3.2.1）：在单个宿主 KSE 的内核时间片内做轻量轮转，不触发内核上下文切换。
export const ULT_SUB_QUANTUM_TICKS = 5;

interface CarrierUltState {
  lastUtid: number | null;
  subUsed: number;
}

export class UltDispatcher {
  // ultSwitchCount 单独统计二级 UCB 切换次数；yieldedUtids 暂存主动让出的 UCB，确保其不会被“子时间片未用完”规则继续选中。
  ultSwitchCount = 0;
  private readonly states = new Map<number, CarrierUltState>();
  private readonly yieldedUtids = new Set<number>();

  /** 选择本 tick 在该载体上执行的 UCB（不在此推进 pc）。 */
  next(carrier: KSE, ucbs: readonly UCB[]): UCB | undefined {
    // 只考察绑定在当前载体 KSE 且未终止的 UCB：二级映射静态固定（boundKseId 不变），绝不跨载体借用或迁移 UCB。
    const bound = ucbs.filter((ucb) => ucb.boundKseId === carrier.kseId && ucb.state !== 'TERMINATED');
    // 每个载体独立维护 lastUtid（轮转游标）与 subUsed（当前 UCB 已用子时间片），首次访问时惰性初始化。
    let state = this.states.get(carrier.kseId);
    if (!state) {
      state = { lastUtid: null, subUsed: 0 };
      this.states.set(carrier.kseId, state);
    }

    // ① 内核阻塞恢复优先级最高：宿主被调度后先做该 UCB 的收尾（若目标已非阻塞就绪则返回）
    // 内核阻塞恢复优先（方案 §3.2.3）：宿主从替某 UCB 承担的内核阻塞中恢复并获得 CPU 时，先把预算交给该 UCB 做恢复收尾。
    if (carrier.blockedOnBehalfOfUtid !== null) {
      const target = bound.find((ucb) => ucb.utid === carrier.blockedOnBehalfOfUtid);
      // 仅当目标 UCB 已回到 READY 才直接锁定它并开启新子时间片；若它尚未就绪则继续走下方常规轮转，不空等。
      if (target && target.state === 'READY') {
        this.markSelected(state, target.utid);
        return target;
      }
      // 目标 UCB 已退出（不在非终止 bound 列表中）时清除宿主的 blockedOnBehalfOfUtid 标记，避免宿主永久保留无效优先权。
      if (!target) {
        // 目标执行流已退出则清理宿主标记，恢复正常选择
        carrier.blockedOnBehalfOfUtid = null;
      }
    }

    // 常规候选池为同载体全部 READY UCB；为空则返回 undefined，由 Kernel 决定宿主随全体阻塞进入睡眠。
    const ready = bound.filter((ucb) => ucb.state === 'READY');
    if (ready.length === 0) return undefined;

    // 检查上次执行的 UCB 是否仍在就绪池且未主动 yield：不满足才可进入轮换分支。
    const current = state.lastUtid !== null ? ready.find((ucb) => ucb.utid === state.lastUtid) : undefined;
    if (current && !this.yieldedUtids.has(current.utid)) {
      // Fiber 铁律（方案 §3.2.1）：永不定时抢占，只要未主动 YIELD、未阻塞、未终止，就一直返回当前 Fiber 续跑。
      if (current.model === 'FIBER') {
        // Fiber 仅主动让出/阻塞才切换
        return current;
      }
      // 普通 ULT 在 5 tick 子时间片未耗尽时继续当前 UCB，减少用户级上下文切换开销。
      if (state.subUsed < ULT_SUB_QUANTUM_TICKS) return current;
    }

    // 轮转选下一个就绪 UCB（以 utid 升序稳定循环）
    // 确定性轮转：按 utid 升序排序后，优先选严格大于 lastUtid 的第一个就绪 UCB；若已在末尾则回绕取 ready[0]。
    ready.sort((a, b) => a.utid - b.utid);
    let chosen: UCB | undefined;
    const lastUtid = state.lastUtid;
    if (lastUtid === null) {
      chosen = ready[0];
    } else {
      const after = ready.filter((ucb) => ucb.utid > lastUtid);
      chosen = after[0] ?? ready[0];
    }
    if (!chosen) return undefined;
    // 锁定新选中的 UCB 并刷新载体游标与子时间片计数，返回该 UCB 供本 tick 执行。
    this.markSelected(state, chosen.utid);
    return chosen;
  }

  /** 记录某载体本 tick 消耗的预算。 */
  noteBudgetConsumed(carrier: KSE, ticks: number): void {
    // 累加本 tick 在载体上实际消耗的时间预算到 subUsed，供下次选择判断 5 tick 子时间片是否耗尽。
    const state = this.states.get(carrier.kseId);
    if (state) state.subUsed += ticks;
  }

  /** 用户态 YIELD：清除当前执行位置，下次立即轮到同载体下一个就绪 UCB/Fiber。 */
  yieldUcb(carrier: KSE, ucb: UCB): void {
    // 用户态主动 YIELD：同时标记 yieldedUtids 并把 subUsed 拉满到 5，双保险保证下一次 next() 立刻换到下一个就绪 UCB/Fiber。
    this.yieldedUtids.add(ucb.utid);
    const state = this.states.get(carrier.kseId);
    if (state && state.lastUtid === ucb.utid) state.subUsed = ULT_SUB_QUANTUM_TICKS;
  }

  /** 清理载体轮转状态（如载体退出）。 */
  resetCarrier(kseId: number): void {
    // 载体退出时销毁其轮转游标状态，释放内存并防止同编号生命周期复用时继承旧 subUsed。
    this.states.delete(kseId);
  }

  /**
   * UCB 触发内核阻塞型 syscall：挂起当前 UCB 并把宿主 KSE 一并挂起（保留 blockedOnBehalfOfUtid）。
   */
  blockCarrier(carrier: KSE, ucb: UCB, reason: UCB['blockReason']): void {
    // UCB 触发内核阻塞系统调用：先挂起 UCB 自身（blockUntilTick=-1 表示只能由事件唤醒，而非定时器唤醒）。
    ucb.state = 'BLOCKED';
    ucb.blockReason = reason;
    ucb.blockUntilTick = -1;
    // 连带挂起宿主 KSE 并从 CPU 摘下：本模型中 UCB 的内核阻塞由宿主代为承担，同载体其他 READY UCB 因此失去运行机会（连带阻塞根源）。
    carrier.state = 'BLOCKED';
    carrier.blockReason = reason;
    carrier.blockUntilTick = -1;
    carrier.cpuId = -1;
    // 记录宿主正在为哪个 UCB 阻塞：后续中断/事件唤醒时凭此关联回目标 UCB，并在唤醒后优先恢复它。
    carrier.blockedOnBehalfOfUtid = ucb.utid;
  }

  /**
   * 唤醒内核阻塞的 UCB：置 READY、写入交付结果由调用方完成；宿主恢复 READY 但保留
   * blockedOnBehalfOfUtid 直到该 UCB 在宿主预算内完成恢复收尾。
   */
  wakeCarrier(carrier: KSE, ucb: UCB): void {
    // 唤醒只改状态与阻塞字段：UCB 回 READY 并清除连带停滞标记；系统调用返回值已由 Kernel 写入 pendingResult。
    ucb.state = 'READY';
    ucb.blockReason = null;
    ucb.blockUntilTick = -1;
    ucb.carrierBlockedCascade = false;
    // 宿主若未终止则恢复 READY 交还第一级调度器，但故意保留 blockedOnBehalfOfUtid：须等收尾真正执行完才清除，防止其他 UCB 插队。
    if (carrier.state !== 'TERMINATED') {
      carrier.state = 'READY';
      carrier.blockReason = null;
      carrier.blockUntilTick = -1;
      carrier.cpuId = -1;
    }
  }

  private markSelected(state: CarrierUltState, utid: number): void {
    // 消费选中 UCB 的 yield 标记；只有 utid 相对上次真正改变才累计 ultSwitchCount 并把 subUsed 归零，同 UCB 续跑不算切换。
    this.yieldedUtids.delete(utid);
    if (state.lastUtid !== utid) {
      this.ultSwitchCount += 1;
      state.lastUtid = utid;
      state.subUsed = 0;
    }
  }
}
