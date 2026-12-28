/**
 * 经典页置换算法独立实验内核（OPT / FIFO / LRU / Clock / LFU / MFU）。
 *
 * 为什么不把 OPT 塞进 PolicyEngine：
 * Belady 最优算法必须知道“以后还会不会访问某页、下一次何时访问”，它只能做离线
 * 理论下界。SimOS 的在线策略禁止读取未来计划；因此本文件放在 memory/ 而不是
 * policy/，且不被 MemoryManager 的在线选区路径调用。界面与实验可以显式调用本文件
 * 比较算法命中率，但运行中的寿命路由仍只能依据当前 tick 与已经发生的事件。
 *
 * 本模块不操作模拟物理页框、不释放真实 BlockRecord。它接收一条页号访问序列，
 * 返回每一步命中/缺页/受害者与汇总指标，供算法教学、回归测试和离线基准复用；
 * 因而无论外部如何传入序列，都不会反向污染在线仿真里的用户块或页表。
 */

/** 当前操作系统课程与教材中最常见的六种页置换策略。 */
export type PageReplacementPolicy = 'OPT' | 'FIFO' | 'LRU' | 'CLOCK' | 'LFU' | 'MFU';

/** 供界面/测试稳定遍历的顺序；这里不包含任何隐式随机策略。 */
export const PAGE_REPLACEMENT_POLICIES: readonly PageReplacementPolicy[] = [
  'OPT', 'FIFO', 'LRU', 'CLOCK', 'LFU', 'MFU',
];

/** 唯一需要未来信息的算法；调用方据此在界面标注“离线理论参考”，不可当作在线策略。 */
export const OFFLINE_PAGE_REPLACEMENT_POLICIES: readonly PageReplacementPolicy[] = ['OPT'];

/** 判定一个算法是否只能用于离线比较。 */
export function isOfflinePageReplacementPolicy(policy: PageReplacementPolicy): boolean {
  return OFFLINE_PAGE_REPLACEMENT_POLICIES.includes(policy);
}

/** 单次访问的完整可解释轨迹；victim=null 表示未发生淘汰（命中或尚有冷页）。 */
export interface PageReplacementStep {
  /** 从 0 开始的访问序号，用作逻辑时间，绝不读取墙钟。 */
  index: number;
  /** 本次访问的逻辑页号。 */
  page: number;
  /** 本次是否命中驻留集。 */
  hit: boolean;
  /** 缺页时被换出的页；仅发生“满框缺页”时非 null。 */
  victim: number | null;
  /** 完成本次访问后驻留的页号；按物理框槽位顺序输出，便于逐帧讲解 Clock 指针。 */
  frames: number[];
}

/** 一条访问序列在固定物理框数下的汇总结果。 */
export interface PageReplacementResult {
  policy: PageReplacementPolicy;
  frameCount: number;
  /** 原样记录输入长度；空序列合法并返回零指标。 */
  references: number;
  hits: number;
  faults: number;
  evictions: number;
  /** floor(faults * 1000 / references)，空序列约定为 0。 */
  faultRatePermille: number;
  /** OPT=true；其它算法=false。在线调用方可用该字段阻止误用。 */
  usesFutureKnowledge: boolean;
  trace: PageReplacementStep[];
}

/**
 * 每个物理框中需要维护的观测字段。
 *
 * 这些字段都是“截至当前访问已经发生的事实”：
 * - loadedAt 是装入时刻，供 FIFO 平局与“最早进入”判断；
 * - lastUsedAt 在每次命中时刷新，供 LRU 找最久未使用者；
 * - useCount 是当前驻留期间的累计访问次数，供 LFU/MFU；
 * - referenced 是 Clock 的第二机会位，命中置 true，扫描到 true 时清 false 并跳过。
 */
interface ResidentCell {
  page: number;
  loadedAt: number;
  lastUsedAt: number;
  useCount: number;
  referenced: boolean;
}

/** 把一个新页装入空框或替换指定槽位；新页只带首次访问事实。 */
function createCell(page: number, logicalTime: number): ResidentCell {
  return {
    page,
    loadedAt: logicalTime,
    lastUsedAt: logicalTime,
    // 首次缺页访问本身计 1 次使用；否则 LFU 的计数会漏掉装入时的那一次访问。
    useCount: 1,
    referenced: true,
  };
}

/** 命中既有页时统一刷新最近使用时刻、频次和 Clock 引用位。 */
function touchCell(cell: ResidentCell, logicalTime: number): void {
  cell.lastUsedAt = logicalTime;
  cell.useCount += 1;
  cell.referenced = true;
}

/**
 * 计算 OPT 在“当前访问之后”的下一引用位置。
 *
 * 只有 OPT 分支调用该函数。INFINITY 表示以后不再访问，是最佳淘汰对象；两个页都不再
 * 访问时由调用方按页号取小者，保证结果可复现。这里读取的是显式传入的离线序列，
 * 与 SimOS 的寿命画像/场景计划完全无关，也没有任何未来字段能流入在线路由。
 */
function nextUseDistance(
  references: readonly number[],
  currentIndex: number,
  page: number,
): number {
  for (let i = currentIndex + 1; i < references.length; i += 1) {
    if (references[i] === page) return i - currentIndex;
  }
  return Number.POSITIVE_INFINITY;
}

/**
 * 非 Clock 策略的受害者选择器。
 *
 * 所有比较都带完整平局规则，不依赖数组实现细节或引擎排序稳定性。注释中的“最早”
 * 指 loadedAt 最小，“最久未用”指 lastUsedAt 最小。
 */
function chooseNonClockVictim(
  resident: readonly ResidentCell[],
  policy: Exclude<PageReplacementPolicy, 'CLOCK'>,
  references: readonly number[],
  currentIndex: number,
): ResidentCell {
  let victim = resident[0]!;
  for (let i = 1; i < resident.length; i += 1) {
    const candidate = resident[i]!;
    if (isBetterVictim(candidate, victim, policy, references, currentIndex)) victim = candidate;
  }
  return victim;
}

/** 返回 true 表示 candidate 比当前 victim 更应被淘汰。 */
function isBetterVictim(
  candidate: ResidentCell,
  victim: ResidentCell,
  policy: Exclude<PageReplacementPolicy, 'CLOCK'>,
  references: readonly number[],
  currentIndex: number,
): boolean {
  if (policy === 'OPT') {
    const candidateNext = nextUseDistance(references, currentIndex, candidate.page);
    const victimNext = nextUseDistance(references, currentIndex, victim.page);
    // 下一次使用越晚越先淘汰；永不再用用 Infinity 表示，平局仍按页号稳定裁决。
    if (candidateNext !== victimNext) return candidateNext > victimNext;
    return candidate.page < victim.page;
  }
  if (policy === 'FIFO') {
    // FIFO 只看进入驻留集的先后，命中不会续命；同一 tick 不会装两页，但 loadedAt 仍显式判平局。
    if (candidate.loadedAt !== victim.loadedAt) return candidate.loadedAt < victim.loadedAt;
    return candidate.page < victim.page;
  }
  if (policy === 'LRU') {
    // 最近一次访问越早越先淘汰；若逻辑时刻相同，再比较装入先后。
    if (candidate.lastUsedAt !== victim.lastUsedAt) return candidate.lastUsedAt < victim.lastUsedAt;
    if (candidate.loadedAt !== victim.loadedAt) return candidate.loadedAt < victim.loadedAt;
    return candidate.page < victim.page;
  }
  if (policy === 'LFU') {
    // LFU 淘汰访问次数最少者；次数相同采用经典 FIFO 平局法，避免同样频次时随机抖动。
    if (candidate.useCount !== victim.useCount) return candidate.useCount < victim.useCount;
    if (candidate.loadedAt !== victim.loadedAt) return candidate.loadedAt < victim.loadedAt;
    return candidate.page < victim.page;
  }
  // MFU 淘汰访问次数最多者；它假设高计数页刚刚被连续用完、近期不会再用。
  // 该反直觉假设正是 MFU 与 LFU 的核心差异，保留原算法而不修正成 LFU。
  if (candidate.useCount !== victim.useCount) return candidate.useCount > victim.useCount;
  if (candidate.loadedAt !== victim.loadedAt) return candidate.loadedAt < victim.loadedAt;
  return candidate.page < victim.page;
}

/**
 * 运行一条页访问序列并返回命中率与逐次轨迹。
 *
 * @param references 逻辑页号序列；每项必须是大于等于 0 的安全整数。页号 0 合法，
 *                   因为这里没有借用 BlockRecord 的“0 表示无效句柄”约定。
 * @param frameCount 可用物理框数，必须为正整数。
 * @param policy     要比较的页置换策略。
 */
export function simulatePageReplacement(
  references: readonly number[],
  frameCount: number,
  policy: PageReplacementPolicy,
): PageReplacementResult {
  if (!Number.isInteger(frameCount) || frameCount <= 0) {
    throw new RangeError('frameCount 必须为正整数');
  }
  for (let i = 0; i < references.length; i += 1) {
    const page = references[i]!;
    if (!Number.isSafeInteger(page) || page < 0) {
      throw new RangeError(`references[${i}] 必须为大于等于 0 的安全整数`);
    }
  }

  // Clock 使用固定长度槽位数组保留环顺序；其它策略只关心已驻留集合，用紧凑数组即可。
  const slots: Array<ResidentCell | null> = Array.from({ length: frameCount }, () => null);
  let loadedCount = 0;
  let clockHand = 0;
  let hits = 0;
  let faults = 0;
  let evictions = 0;
  const trace: PageReplacementStep[] = [];

  for (let index = 0; index < references.length; index += 1) {
    const page = references[index]!;
    const hitIndex = slots.findIndex((cell) => cell?.page === page);
    if (hitIndex >= 0) {
      // 命中不增加驻留页数，只更新算法所需的在线观测事实。
      touchCell(slots[hitIndex]!, index);
      hits += 1;
      trace.push({
        index,
        page,
        hit: true,
        victim: null,
        frames: slots.filter((cell): cell is ResidentCell => cell !== null).map((cell) => cell.page),
      });
      continue;
    }

    faults += 1;
    let victim: number | null = null;
    if (loadedCount < frameCount) {
      // 冷启动仍有空框：任一正常算法都应先填满空框，不得在空框存在时提前淘汰热页。
      slots[loadedCount] = createCell(page, index);
      loadedCount += 1;
    } else if (policy === 'CLOCK') {
      /*
       * Clock（Second Chance）：
       * 1. 从时钟指针处检查当前页；
       * 2. referenced=true 表示最近被访问过，给它第二次机会：清 0 并顺时针跳过；
       * 3. 遇到 referenced=false 的页立即淘汰，新页装进该框；
       * 4. 指针移到被替换框的后一格，继续下一轮。
       *
       * 最坏会扫完整圈；每轮至少清除一个 true，因此循环必然结束，不会出现死循环。
       */
      while (clockHand < slots.length) {
        const candidate = slots[clockHand]!;
        if (!candidate.referenced) {
          victim = candidate.page;
          slots[clockHand] = createCell(page, index);
          clockHand = (clockHand + 1) % frameCount;
          break;
        }
        candidate.referenced = false;
        clockHand = (clockHand + 1) % frameCount;
      }
      evictions += 1;
    } else {
      // 非 Clock 策略已满框：按各自规则在全部驻留页中确定唯一受害者并原位替换。
      const resident = slots as ResidentCell[];
      const selected = chooseNonClockVictim(resident, policy, references, index);
      const replaceIndex = slots.findIndex((cell) => cell?.page === selected.page);
      victim = selected.page;
      slots[replaceIndex] = createCell(page, index);
      evictions += 1;
    }

    trace.push({
      index,
      page,
      hit: false,
      victim,
      frames: slots.filter((cell): cell is ResidentCell => cell !== null).map((cell) => cell.page),
    });
  }

  return {
    policy,
    frameCount,
    references: references.length,
    hits,
    faults,
    evictions,
    faultRatePermille: references.length === 0 ? 0 : Math.floor((faults * 1000) / references.length),
    usesFutureKnowledge: policy === 'OPT',
    trace,
  };
}
