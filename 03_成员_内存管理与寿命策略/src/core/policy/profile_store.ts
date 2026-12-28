/** 32 槽上下文寿命滑窗、在途超龄表与自然释放样本管理（设计 §5.3.1）。 */
// 导入监控事件与寿命推断类型，以及推断器阈值常量和纯函数；画像库只存观测结果，推理规则集中在 inferencer.ts。
import type { BehaviorTag, LifecycleEstimate, MonitorEvent } from '../../../../01_组长_架构与内核/src/core/types';
import { FAST_LIFE_MAX_TICKS, inferLifecycle, SLOW_LIFE_MIN_TICKS, WINDOW_N } from './inferencer';

// 单个上下文的画像统计：以“代码调用点 allocSiteId + 是否共享”为粒度聚合寿命分布，而非按 PID 聚合。
export interface ContextStat {
  // 画像库主键，由 buildContextKey 生成（格式 S|site 或 U|site）。
  contextKey: string;
  // 静态代码分配站点标识（不含行为标签，防止同一代码点被切碎成多个稀疏画像）。
  allocSiteId: string;
  // 是否共享内存对象（共享对象与非共享对象分开学习寿命）。
  isShared: boolean;
  // 32 槽环形队列：存最近 32 次自然释放的寿命类别编码（0=快、1=中、2=慢）。
  ring: Uint8Array;
  // 下一次写入的槽位游标（模 32 循环），指向当前最老样本所在位置。
  head: number;
  // 滑窗内当前有效样本数（0..32），未满 32 时只增不覆盖，满 32 后覆盖最老样本。
  windowSamples: number;
  // 滑窗内三类寿命样本的实时计数，供推断器 O(1) 读取而无需每次遍历 32 槽。
  fastCount: number;
  normalCount: number;
  slowCount: number;
  /** 累计进入学习滑窗的真实自然释放次数（仅供界面显示“已学习累计 N 次”，绝不代入后验公式）。 */
  totalLifetimeClosed: number;
  // 因非自然原因（如退出回收、页缓存 LRU）被释放而未进入滑窗的次数：单独记账用于诊断选择偏差。
  nonProfiledFreeCount: number;
  lastPid: number;
  lastAllocTick: number;
  // 最近一次分配事件的全局单调序号，供 getLatestContextForPid 精确找出某进程最近活动过的上下文。
  lastSeq: number;
}

// blockId -> 上下文与分配时刻的反查索引项：让 FREE 事件仅凭 blockId 就能 O(1) 找到它属于哪个上下文。
interface BlockIndexEntry {
  contextKey: string;
  allocTick: number;
}

// 上下文键构造函数：只拼接是否共享标志与静态代码站点 allocSiteId，刻意不拼 behaviorTag！
// 为什么不拼 behaviorTag：同一处 malloc/calloc 在不同时期可能被不同行为模式的线程调用，
// 若把行为标签拼进键里会把同一调用点的样本切碎成许多小样本上下文，导致冷启动永远学不够样本。
export function buildContextKey(allocSiteId: string, isShared: boolean): string {
  return `${isShared ? 'S' : 'U'}|${allocSiteId}`;
}

export class ProfileStore {
  // 全部上下文画像表（按 contextKey 索引）。
  readonly contexts = new Map<string, ContextStat>();
  // 全部在途业务块反查表（blockId -> 上下文与 allocTick）。
  readonly blockIndex = new Map<number, BlockIndexEntry>();
  /** 按 contextKey 分桶的在途表；桶内 Map 插入顺序即 allocTick 非降序，供超龄扫描安全早停。 */
  readonly activeInFlightByKey = new Map<string, Map<number, number>>();
  // 全局未纳入画像的非自然释放计数（系统级口径）。
  nonProfiledFreeCount = 0;
  private onlineProfile: boolean;
  private eventSeq = 0;

  constructor(onlineProfile = true) {
    this.onlineProfile = onlineProfile;
  }

  setOnlineProfile(enabled: boolean): void {
    this.onlineProfile = enabled;
  }

  // 获取或惰性创建上下文统计项：首次出现某调用点时分配定长 Uint8Array(32) 滑窗与各零计数器。
  private ensureContext(allocSiteId: string, isShared: boolean): ContextStat {
    const key = buildContextKey(allocSiteId, isShared);
    let stat = this.contexts.get(key);
    if (!stat) {
      stat = {
        contextKey: key, allocSiteId, isShared, ring: new Uint8Array(WINDOW_N), head: 0,
        windowSamples: 0, fastCount: 0, normalCount: 0, slowCount: 0,
        totalLifetimeClosed: 0, nonProfiledFreeCount: 0, lastPid: 0, lastAllocTick: 0, lastSeq: 0,
      };
      this.contexts.set(key, stat);
    }
    return stat;
  }

  onEvent(ev: MonitorEvent): void {
    if (ev.type === 'ALLOC') {
      // 防呆：栈块与内核自有缓冲块不进入业务寿命画像。
      // 即便内存层漏过滤，画像库自身再守一道白名单，防止栈固定生命周期或内核淘汰策略污染业务先验。
      if (ev.isKernelOwned || ev.allocSiteId.startsWith('KERNEL_STACK@')
          || ev.allocSiteId.startsWith('USER_STACK@') || ev.allocSiteId.startsWith('KERNEL_BUFFER@')) {
        return;
      }
      const stat = this.ensureContext(ev.allocSiteId, ev.isShared);
      stat.lastPid = ev.pid;
      stat.lastAllocTick = ev.tick;
      this.eventSeq += 1;
      stat.lastSeq = this.eventSeq;

      // 防御同一 blockId 重复登记（理论上 blockId 不复用，防御性写保证旧桶无残留悬空引用）。
      const existing = this.blockIndex.get(ev.blockId);
      if (existing) this.removeInFlight(existing.contextKey, ev.blockId);
      this.blockIndex.set(ev.blockId, { contextKey: stat.contextKey, allocTick: ev.tick });
      // 记入该上下文的在途表：JS Map 保持插入顺序，按分配先后插入意味着桶内 allocTick 单调非降序。
      let bucket = this.activeInFlightByKey.get(stat.contextKey);
      if (!bucket) {
        bucket = new Map<number, number>();
        this.activeInFlightByKey.set(stat.contextKey, bucket);
      }
      bucket.set(ev.blockId, ev.tick);
      return;
    }

    if (ev.type !== 'FREE') return;
    // FREE 只凭 blockId 走 blockIndex O(1) 反查；查不到说明非业务块或已释放，直接幂等忽略。
    const indexed = this.blockIndex.get(ev.blockId);
    if (!indexed) return;
    // 无论后续是否纳入学习滑窗，块既已释放就立即从“在途表”移除，防止已释放块被当成仍在存活的超龄样本重复计数。
    this.blockIndex.delete(ev.blockId);
    this.removeInFlight(indexed.contextKey, ev.blockId);

    const stat = this.contexts.get(indexed.contextKey);
    if (!stat) return;
    // 学习白名单铁律：只有用户主动 SYS_FREE 与自然到期 TIMER_FREE 才代表“块真正寿终正寝”。
    // 为什么排除 EXIT_RECLAIM / CACHE_LRU / ANCHOR_CLOSE：这些释放是进程退出或策略回收器主动淘汰的结果，
    // 如果把策略自己淘汰的快区页缓存样本当成“自然短寿命”喂回画像，策略会学到“快区寿命短”的自我强化循环（自反馈污染）！
    if (ev.reason !== 'SYS_FREE' && ev.reason !== 'TIMER_FREE') {
      stat.nonProfiledFreeCount += 1;
      this.nonProfiledFreeCount += 1;
      return;
    }
    // A1 消融关闭在线画像时：在途表仍照常维护（上面已移除），但不写入寿命滑窗。
    if (!this.onlineProfile) return;

    const lifeTicks = Math.max(0, ev.freeTick - indexed.allocTick);
    // 将真实寿命映射为 0/1/2 三档编码：<=200 快档(0)、<2000 中档(1)、>=2000 慢档(2)。
    const code = lifeTicks <= FAST_LIFE_MAX_TICKS ? 0 : lifeTicks < SLOW_LIFE_MIN_TICKS ? 1 : 2;
    if (stat.windowSamples >= WINDOW_N) {
      // 滑窗已满 32 槽：写入前先读出当前 head 位置上的最老样本编码并从对应计数桶减去，
      // 实现固定长度滑动窗口的“寿命记忆遗忘”，业务负载切换相位后旧分布最多 32 个样本就会被挤光。
      const old = stat.ring[stat.head] ?? 0;
      if (old === 0) stat.fastCount -= 1;
      else if (old === 1) stat.normalCount -= 1;
      else stat.slowCount -= 1;
    } else {
      // 未满 32 槽时只扩充样本基数，不挤掉任何已有样本。
      stat.windowSamples += 1;
    }
    stat.ring[stat.head] = code;
    stat.head = (stat.head + 1) % WINDOW_N;
    if (code === 0) stat.fastCount += 1;
    else if (code === 1) stat.normalCount += 1;
    else stat.slowCount += 1;
    stat.totalLifetimeClosed += 1;
  }

  // 从指定上下文在途桶移除块；桶空后删除外层 Map 键，避免长期运行遗留大量空桶。
  private removeInFlight(contextKey: string, blockId: number): void {
    const bucket = this.activeInFlightByKey.get(contextKey);
    if (!bucket) return;
    bucket.delete(blockId);
    if (bucket.size === 0) this.activeInFlightByKey.delete(contextKey);
  }

  getOverdueRaw(contextKey: string, nowTick: number): { overdueMidRaw: number; overdueLongRaw: number } {
    let overdueMidRaw = 0;
    let overdueLongRaw = 0;
    const bucket = this.activeInFlightByKey.get(contextKey);
    if (!bucket) return { overdueMidRaw, overdueLongRaw };
    for (const allocTick of bucket.values()) {
      const age = nowTick - allocTick;
      // 在途表桶内插入顺序即 allocTick 非降序（age 单调非增），一旦遇到 age <= 200 的年轻块，
      // 后面的块只会更年轻，直接 break 早停，无需扫描整个在途集合，复杂度只与超龄块数有关。
      if (age <= FAST_LIFE_MAX_TICKS) break;
      // 超龄分桶：age >= 2000 说明已活过慢寿命门槛仍未释放，是强长寿右删失信号；200<age<2000 是中档待证信号。
      if (age >= SLOW_LIFE_MIN_TICKS) overdueLongRaw += 1;
      else overdueMidRaw += 1;
    }
    return { overdueMidRaw, overdueLongRaw };
  }

  estimateContext(
    allocSiteId: string, isShared: boolean, behaviorTag: BehaviorTag, nowTick: number, onlineProfile = this.onlineProfile,
  ): LifecycleEstimate {
    const key = buildContextKey(allocSiteId, isShared);
    const stat = this.contexts.get(key);
    // 在线画像关闭时超龄证据直接按 0 传给推断器；滑窗计数同理在 onlineProfile=false 时由 inferencer 统一忽略。
    const overdue = onlineProfile ? this.getOverdueRaw(key, nowTick) : { overdueMidRaw: 0, overdueLongRaw: 0 };
    // 把上下文滑窗计数、实时超龄两桶计数、行为标签和开关打包给纯函数 inferLifecycle 统一计算后验。
    // 从未见过的上下文用 ?? 0 兜底：滑窗为 0 样本，推断结果自动退化为行为先验收缩加冷启动试探规则。
    return inferLifecycle({
      // 三类自然释放滑窗计数与当前滑窗样本数（决定超龄退避额度 overdueCap）。
      fastCount: stat?.fastCount ?? 0,
      normalCount: stat?.normalCount ?? 0,
      slowCount: stat?.slowCount ?? 0,
      windowSamples: stat?.windowSamples ?? 0,
      // 在途超龄两桶原始计数与行为先验标签、在线画像开关。
      overdueMidRaw: overdue.overdueMidRaw,
      overdueLongRaw: overdue.overdueLongRaw,
      behaviorTag,
      onlineProfile,
    });
  }

  // 查找某 PID 最近一次分配所属的上下文画像（供 UI 展示该进程当前主要在学哪个调用点）。
  getLatestContextForPid(pid: number): ContextStat | undefined {
    let best: ContextStat | undefined;
    for (const stat of this.contexts.values()) {
      if (stat.lastPid !== pid) continue;
      if (!best || stat.lastSeq > best.lastSeq) best = stat;
    }
    return best;
  }

  // 按 contextKey 字典序排序返回画像列表，保证界面表格与无头快照输出顺序确定、便于跨运行逐字节对比。
  getSortedContexts(): ContextStat[] {
    return [...this.contexts.values()].sort((a, b) => (a.contextKey < b.contextKey ? -1 : a.contextKey > b.contextKey ? 1 : 0));
  }
}
