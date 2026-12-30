/**
 * 经典内存策略行为测试。
 *
 * 这些用例不检查“名字存在”这一弱条件，而是直接验证：
 * 1. 五种放置策略面对同一候选集时按各自定义作出不同裁决；
 * 2. 策略预设能经 MemoryManager 真正生效，Next Fit 的新页游标不会退化成 First Fit；
 * 3. 六种页置换算法有完整轨迹、确定性平局规则，且 OPT 被明确标记为使用未来信息的离线基准。
 */
import { describe, expect, test } from 'vitest';
import {
  MemoryManager, PAGE_REPLACEMENT_POLICIES, isOfflinePageReplacementPolicy,
  simulatePageReplacement,
} from '../../src/core/memory';
import {
  pickBestFitPage, pickFirstFitPage, pickNextFitPage, pickQuickFitPage, pickWorstFitPage,
  pickLifetimePage,
} from '../../src/core/memory/slab';
import { MetricsSampler } from '../../src/core/memory/metrics';
import { PolicyEngine } from '../../src/core/policy';
import type {
  KernelAllocRequest, MemoryDeps, PolicySwitches, SlabPageInfo,
} from '../../../01_组长_架构与内核/src/core/types';

const SWITCHES: PolicySwitches = {
  enable_behavior_trace: false,
  enable_online_profile: false,
  enable_anchor_bind: true,
  enable_context_cluster: false,
  enable_compaction: false,
};

function deps(): Partial<MemoryDeps> {
  return {
    poolMode: 'GLOBAL',
    fallbackZoneId: 'Z_NORMAL',
    getPolicySwitches: () => SWITCHES,
    isAnchorReclaimEnabled: () => true,
    emitMonitorEvent: () => {},
    getCurrentAllocCallOrdinals: () => null,
    reclaimCleanPageCache: () => 0,
    decideAllocation: () => ({
      targetZoneId: 'GLOBAL', lifeClassUsed: 'UNKNOWN', reasonCode: 'RC_UNKNOWN_NORMAL',
      reasonText: '经典策略测试占位', zoneScores: {}, requestPageMerge: false,
    }),
  };
}

function req(pid: number, sizeBytes: number, tick = 1): KernelAllocRequest {
  return {
    pid, kseId: pid, creatorUtid: null, sizeBytes, isShared: false, isKernelOwned: false,
    isKernelStack: false, channel: 'BUSINESS', allocSiteId: 'classic-fixture',
    anchor: null, tick,
  };
}

/** 构造只读候选页；除选择算法关心的字段外，其余字段均满足 Slab 兼容页结构。 */
function slabPage(pfn: number, liveSlots: number): SlabPageInfo {
  return {
    pfn, ownerZone: 'GLOBAL', ownerPid: 1, isSharedPage: false, pageKind: 'USER_PRIVATE',
    slotSize: 1024, totalSlots: 4, liveSlots, pinnedSlotCount: 0,
    slotBlocks: new Int32Array(4), clusterSiteId: 'classic-fixture', pageLifeClass: 'UNKNOWN',
    lastTouchTick: 0,
  };
}

describe('五种经典放置策略', () => {
  test('同一候选集上 FF/BF/WF/QF/NF 的选择符合各自定义', () => {
    // pfn0 只剩 1 槽、pfn1 剩 3 槽、pfn2 剩 2 槽，故意打乱插入顺序验证不依赖 Map 顺序。
    const candidates = [slabPage(2, 2), slabPage(0, 3), slabPage(1, 1)];
    expect(pickFirstFitPage(candidates)?.pfn).toBe(0);
    expect(pickBestFitPage(candidates)?.pfn).toBe(0);
    expect(pickWorstFitPage(candidates)?.pfn).toBe(1);
    expect(pickQuickFitPage(candidates)?.pfn).toBe(0);
    // QF 桶内热页栈为旧→新：栈顶 pfn1 优先于最小 pfn0；失效/满载项会被安全跳过。
    expect(pickQuickFitPage(candidates, [0, 1])?.pfn).toBe(1);
    expect(pickQuickFitPage(candidates, [99, 0])?.pfn).toBe(0);

    // Next Fit 从游标 1 开始：pfn1 距离 0 最先命中；游标 3 时只有 pfn0 在回绕第一格。
    expect(pickNextFitPage(candidates, 1, 8)).toEqual({ page: candidates[2], nextCursor: 2 });
    expect(pickNextFitPage(candidates, 3, 8).page?.pfn).toBe(0);
    expect(pickNextFitPage(candidates, -7, 8).page?.pfn).toBe(1);
    expect(pickNextFitPage([], 10, 8)).toEqual({ page: null, nextCursor: 2 });
  });

  test('Next Fit 新页从游标环回领空框，不复用被释放的低地址空框', () => {
    const memory = new MemoryManager(8, deps(), { groupId: 'C1_NF' });
    const first = memory.sysAlloc(req(1, 1024, 1));
    const second = memory.sysAlloc(req(2, 1024, 2));
    expect(first.ok && second.ok).toBe(true);
    expect(memory.getBlock(first.blockId)!.pfns).toEqual([0]);
    expect(memory.getBlock(second.blockId)!.pfns).toEqual([1]);

    // 释放后 pfn0 重新成为最低空闲片；FF 会立刻拿 0，NF 的游标已到 2，必须取 2。
    expect(memory.sysFree(1, 1, null, first.blockId, 3)).toBe(true);
    const third = memory.sysAlloc(req(3, 1024, 4));
    expect(third.ok).toBe(true);
    expect(memory.getBlock(third.blockId)!.pfns).toEqual([2]);
  });

  test('Worst Fit 选最空页，Quick Fit 按热页栈复用并与 First Fit 产生真实差异', () => {
    const worst = new MemoryManager(8, deps(), { groupId: 'C2_WF' });
    const ids: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const out = worst.sysAlloc(req(1, 1024, i));
      expect(out.ok).toBe(true);
      ids.push(out.blockId);
    }
    // 前四块填满 pfn0，第五块开 pfn1；释放 pfn0 一个槽后两页都半满。
    expect(worst.getBlock(ids[4]!)!.pfns).toEqual([1]);
    expect(worst.sysFree(1, 1, null, ids[0]!, 10)).toBe(true);
    const worstOutcome = worst.sysAlloc(req(1, 1024, 11));
    expect(worstOutcome.ok).toBe(true);
    // pfn1 有 3 个空槽，比 pfn0 的 1 个空槽更“坏”，Worst Fit 必须继续填 pfn1。
    expect(worst.getBlock(worstOutcome.blockId)!.pfns).toEqual([1]);
    expect(worstOutcome.decision?.reasonText).toContain('最坏适应');

    // 用同一分配/释放历史比较 G1_FF 与 C3_QF。前六块使 pfn0 满、pfn1 两槽，
    // 随后依次释放 pfn0 与 pfn1 各一槽，使 pfn1 成为 Quick Fit 桶内最近释放的热页。
    const run = (groupId: 'G1_FF' | 'C3_QF', tickBase: number): { memory: MemoryManager; finalPfn: number; decisionText: string } => {
      const memory = new MemoryManager(8, deps(), { groupId });
      const ids: number[] = [];
      for (let i = 0; i < 6; i += 1) {
        const out = memory.sysAlloc(req(1, 1024, tickBase + i));
        expect(out.ok).toBe(true);
        ids.push(out.blockId);
      }
      expect(memory.sysFree(1, 1, null, ids[0]!, tickBase + 6)).toBe(true);
      expect(memory.sysFree(1, 1, null, ids[4]!, tickBase + 7)).toBe(true);
      const out = memory.sysAlloc(req(1, 1024, tickBase + 8));
      expect(out.ok).toBe(true);
      return {
        memory,
        finalPfn: memory.getBlock(out.blockId)!.pfns[0]!,
        decisionText: out.decision?.reasonText ?? '',
      };
    };
    const firstFit = run('G1_FF', 100);
    const quickFit = run('C3_QF', 200);
    // FF 永远回到最小 pfn0；QF 必须复用刚释放冷却槽的 pfn1，证明不再与 G1 逐项等价。
    expect(firstFit.finalPfn).toBe(0);
    expect(quickFit.finalPfn).toBe(1);
    expect(quickFit.decisionText).toContain('快速适应');
    expect(quickFit.decisionText).toContain('1024B');
  });

  test('经典全局组是后台整理基线，即使外部误开整理开关也不产生矛盾建议', () => {
    // C 组默认 compaction=false；这里故意覆盖为 true，验证策略引擎仍按 GLOBAL 基线身份拦截。
    const engine = new PolicyEngine({ groupId: 'C2_WF', switches: { enable_compaction: true } });
    expect(engine.onTick(500).suggestCompact).toBe(false);
  });

  test('test_context_cluster_switch_prefers_same_site_over_fuller_other_site', () => {
    // 两张候选页已经由寿命区与 pageLifeClass 硬过滤为相同 FAST 档，唯一变量是聚簇开关。
    // 同站点页只剩 3 个空槽；异站点页只剩 1 个空槽（更满）。关闭聚簇时应选更满的异站点页。
    const sameSiteNotFullest: SlabPageInfo = {
      ...slabPage(10, 1), clusterSiteId: 'site-A',
    };
    const otherSiteFuller: SlabPageInfo = {
      ...slabPage(20, 3), clusterSiteId: 'site-B',
    };
    const candidates = [otherSiteFuller, sameSiteNotFullest];
    const request = { ...req(1, 1024, 1), allocSiteId: 'site-A' };

    const enabled = pickLifetimePage(candidates, request, 'FAST', true);
    expect(enabled?.page.pfn).toBe(10);
    expect(enabled?.siteKeyHit).toBe(true);

    const disabled = pickLifetimePage(candidates, request, 'FAST', false);
    expect(disabled?.page.pfn).toBe(20);
    expect(disabled?.siteKeyHit).toBe(false);
    expect(otherSiteFuller.totalSlots - otherSiteFuller.liveSlots)
      .toBeLessThan(sameSiteNotFullest.totalSlots - sameSiteNotFullest.liveSlots);
  });

  test('运行时 ZoneSummary 带精确聚簇证据键，供 router 判定 +25 分', () => {
    const memoryDeps = deps();
    memoryDeps.poolMode = 'LIFETIME_ZONES';
    memoryDeps.decideAllocation = () => ({
      targetZoneId: 'Z_FAST', lifeClassUsed: 'FAST', reasonCode: 'RC_LIFE_ZONE_NEW',
      reasonText: '聚类证据夹具固定进入快区', zoneScores: {}, requestPageMerge: false,
    });
    const memory = new MemoryManager(8, memoryDeps, { groupId: 'G4_OURS', kConfig: 3 });
    const outcome = memory.sysAlloc({ ...req(1, 512, 1), allocSiteId: 'cluster-site@N0' });
    expect(outcome.ok).toBe(true);
    const fast = memory.getZoneSummaries().find((summary) => summary.zoneId === 'Z_FAST')!;
    // 512B 请求映射到 512 槽宽；新页为 FAST 且仍半满，复合键计数必须精确为 1。
    expect(fast.clusterSiteCounts?.['512:FAST:cluster-site@N0']).toBe(1);
    expect(fast.clusterSiteCounts?.['512:NORMAL:cluster-site@N0']).toBeUndefined();
  });
});

describe('指标采样精度', () => {
  test('strandedWastePermille 不因逐点 floor 丢失低于 1‰ 的非零滞留', () => {
    const totalBytes = 4096 * 4096;
    const sampler = new MetricsSampler(totalBytes);
    // 16000B≈0.954‰、18000B≈1.073‰；各 16 个点的真实时间均值≈1.013‰，
    // 正确口径期末取整为 1；旧实现逐点得到 0/1 后再平均会错误得到 0。
    sampler.advanceTo(32 * 16, () => ({
      freePoolFrames: 100,
      strandedBytes: sampler.sampleCount % 2 === 0 ? 16000 : 18000,
    }));
    expect(sampler.sampleCount).toBe(32);
    expect(sampler.strandedWastePermille()).toBe(1);
  });
});

describe('六种经典页置换策略', () => {
  // Belady 教材常用序列；三框时 FIFO=9 次、LRU=10 次、OPT=7 次，足以区分算法实现。
  const REFS = [1, 2, 3, 4, 1, 2, 5, 1, 2, 3, 4, 5] as const;

  test('OPT/FIFO/LRU 在标准序列上给出正确缺页次数与完整轨迹', () => {
    const opt = simulatePageReplacement(REFS, 3, 'OPT');
    const fifo = simulatePageReplacement(REFS, 3, 'FIFO');
    const lru = simulatePageReplacement(REFS, 3, 'LRU');
    expect(opt.faults).toBe(7);
    expect(fifo.faults).toBe(9);
    expect(lru.faults).toBe(10);
    for (const result of [opt, fifo, lru]) {
      expect(result.hits + result.faults).toBe(REFS.length);
      expect(result.evictions).toBe(result.faults - 3);
      expect(result.trace).toHaveLength(REFS.length);
      // 前两次访问属于从 0 开始装冷页，第三次起三个物理框才被填满。
      expect(result.trace.slice(2).every((step) => step.frames.length === 3)).toBe(true);
    }
    // 第 4 次访问是冷启动后的首次满框缺页，FIFO 必然淘汰最早装入的 1。
    expect(fifo.trace[3]!.victim).toBe(1);
    expect(lru.trace[3]!.victim).toBe(1);
    // 第 4 次访问 4 时，已有页 3 在离线序列中下次出现得最晚；OPT 淘汰 3，LRU 只能依据过去淘汰最久未用的 1。
    expect(opt.trace[3]!.victim).toBe(3);
    // 到第 7 次访问 5 时，LRU 的驻留页为 [4,1,2]，其中最久未用的是 4。
    expect(lru.trace[6]!.victim).toBe(4);
    expect(opt.trace[6]!.victim).toBe(4);
  });

  test('Clock/LFU/MFU 与其它策略均输出确定性且自洽的结果', () => {
    const results = PAGE_REPLACEMENT_POLICIES.map((policy) => simulatePageReplacement(REFS, 3, policy));
    for (const result of results) {
      // 每种算法都遵守容量上限、访问守恒和固定输入可复现三条不变量。
      expect(result.hits + result.faults).toBe(REFS.length);
      expect(result.trace.every((step) => step.frames.length <= 3)).toBe(true);
      expect(simulatePageReplacement(REFS, 3, result.policy)).toEqual(result);
    }
    const opt = results.find((result) => result.policy === 'OPT')!;
    for (const result of results) {
      // OPT 是同序列离线理论下界；实现若误读未来，必然不可能优于所有在线算法。
      expect(opt.faults).toBeLessThanOrEqual(result.faults);
      expect(result.usesFutureKnowledge).toBe(result.policy === 'OPT');
    }
    expect(isOfflinePageReplacementPolicy('OPT')).toBe(true);
    expect(isOfflinePageReplacementPolicy('LRU')).toBe(false);

    // Clock 从指针 0 开始：1、2 的引用位都为 true，首次扫描各给一次机会并清零，
    // 回绕后先遇到已无第二机会的 1，因此受害者必须是指针起点的 1。
    const clock = simulatePageReplacement([1, 2, 1, 1, 3], 2, 'CLOCK');
    expect(clock.trace[4]!.victim).toBe(1);
    // MFU 在等频时按先装入者裁决；访问 1 两次后 MFU 会淘汰高频页 1。
    const mfu = simulatePageReplacement([1, 1, 2, 3], 2, 'MFU');
    expect(mfu.trace[3]!.victim).toBe(1);
  });

  test('空序列、页号 0 与非法参数边界', () => {
    const empty = simulatePageReplacement([], 2, 'LRU');
    expect(empty).toMatchObject({ hits: 0, faults: 0, evictions: 0, faultRatePermille: 0, trace: [] });
    expect(simulatePageReplacement([0, 0], 1, 'FIFO')).toMatchObject({ hits: 1, faults: 1, evictions: 0 });
    expect(() => simulatePageReplacement([1], 0, 'LRU')).toThrow(RangeError);
    expect(() => simulatePageReplacement([-1], 1, 'LRU')).toThrow(RangeError);
    expect(() => simulatePageReplacement([1.5], 1, 'LRU')).toThrow(RangeError);
  });
});
