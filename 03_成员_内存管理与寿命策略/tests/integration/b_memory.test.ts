/**
 * B 组内存管理专项测试（方案 §12.1 B 组 + 纯 M 的 D 组契约用例）。
 * 仅依赖 MemoryManager 公开接口与注入回调，不导入策略层实现与内核总装。
 */
import { describe, expect, test } from 'vitest';
import { MemoryManager, isBusinessUserBlock } from '../../src/core/memory';
import { executeTwoPhaseCompaction } from '../../src/core/memory/defrag';
import type {
  AllocDecision, BlockRecord, KernelAllocRequest, LifeClass, MemoryDeps,
  PageTableEntry, PolicySwitches, SlabPageInfo, ZoneId,
} from '../../../01_组长_架构与内核/src/core/types';

/** 可复现的伪随机数发生器（避免测试随机种子漂移）。 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function allSwitches(on: boolean, overrides?: Partial<PolicySwitches>): PolicySwitches {
  return {
    enable_behavior_trace: on,
    enable_online_profile: on,
    enable_anchor_bind: on,
    enable_context_cluster: on,
    enable_compaction: on,
    ...(overrides ?? {}),
  };
}

function makeReq(pid: number, sizeBytes: number, patch: Partial<KernelAllocRequest> = {}): KernelAllocRequest {
  return {
    pid,
    kseId: pid,
    creatorUtid: null,
    sizeBytes,
    anchor: null,
    allocSiteId: 'site-default',
    channel: 'BUSINESS',
    isShared: false,
    isKernelOwned: false,
    isKernelStack: false,
    tick: 1,
    ...patch,
  };
}

function fixedDecision(targetZoneId: ZoneId, lifeClassUsed: LifeClass = 'UNKNOWN'): AllocDecision {
  return {
    targetZoneId,
    lifeClassUsed,
    reasonCode: lifeClassUsed === 'UNKNOWN' ? 'RC_UNKNOWN_NORMAL' : 'RC_LIFE_ZONE_NEW',
    reasonText: `测试固定路由 ${targetZoneId}/${lifeClassUsed}`,
    zoneScores: {},
    requestPageMerge: false,
  };
}

function makeDeps(patch: Partial<MemoryDeps> = {}, switchOverrides?: Partial<PolicySwitches>): Partial<MemoryDeps> {
  return {
    poolMode: 'LIFETIME_ZONES',
    fallbackZoneId: 'Z_NORMAL',
    getPolicySwitches: () => allSwitches(true, switchOverrides),
    isAnchorReclaimEnabled: () => (switchOverrides?.enable_anchor_bind ?? true),
    emitMonitorEvent: () => {},
    getCurrentAllocCallOrdinals: () => null,
    reclaimCleanPageCache: () => 0,
    decideAllocation: (req: KernelAllocRequest) => fixedDecision('Z_NORMAL', 'UNKNOWN'),
    ...patch,
  };
}

/** 构造同一进程同一尺寸档的多页私有 Slab，并精确设置每页存活槽数。 */
function buildSlabPagesWithLiveCounts(
  memory: MemoryManager,
  pid: number,
  sizeBytes: number,
  liveCounts: number[],
  patch: Partial<KernelAllocRequest> = {},
): Array<{ pfn: number; vpn: number; liveBlockIds: number[] }> {
  const slotSize = memorySizeToSlot(sizeBytes);
  const totalSlots = 4096 / slotSize;
  expect(liveCounts.every((c) => c >= 1 && c <= totalSlots)).toBe(true);
  const targetTotal = liveCounts.reduce((a, b) => a + b, 0);
  const allocated: number[] = [];
  const collectByPage = (): Map<number, number[]> => {
    const m = new Map<number, number[]>();
    for (const id of allocated) {
      const b = memory.getBlock(id)!;
      const pfn = b.pfns[0]!;
      const list = m.get(pfn) ?? [];
      list.push(id);
      m.set(pfn, list);
    }
    return m;
  };
  const enoughOpened = (m: Map<number, number[]>): boolean => {
    if (m.size !== liveCounts.length) return false;
    const pfns = Array.from(m.keys()).sort((a, b) => a - b);
    return pfns.every((pfn, i) => (m.get(pfn)?.length ?? 0) >= liveCounts[i]!);
  };
  let cursor = 0;
  const initialTarget = Math.max(targetTotal, liveCounts.length * 2);
  while (allocated.length < initialTarget || !enoughOpened(collectByPage())) {
    const outcome = memory.sysAlloc(makeReq(pid, sizeBytes, { tick: cursor + 1, ...patch }));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) break;
    allocated.push(outcome.blockId);
    cursor += 1;
  }
  // 依 pfn 从小到大识别页
  const pfnToIds = collectByPage();
  const pfns = Array.from(pfnToIds.keys()).sort((a, b) => a - b);
  expect(pfns.length).toBe(liveCounts.length);
  const result: Array<{ pfn: number; vpn: number; liveBlockIds: number[] }> = [];
  for (let i = 0; i < pfns.length; i += 1) {
    const pfn = pfns[i]!;
    const ids = (pfnToIds.get(pfn) ?? []).slice().sort((a, b) => a - b);
    const keep = liveCounts[i]!;
    const toFree = ids.slice(keep);
    const liveIds = ids.slice(0, keep);
    for (const id of toFree) {
      expect(memory.sysFree(pid, memory.getBlock(id)!.creatorKseId, memory.getBlock(id)!.creatorUtid, id, 1000 + i)).toBe(true);
    }
    result.push({ pfn, vpn: memory.getBlock(liveIds[0] ?? ids[0]!)!.vpnBase, liveBlockIds: liveIds });
  }
  return result;
}

function memorySizeToSlot(size: number): number {
  for (const s of [64, 128, 256, 512, 1024, 2048]) if (s >= size) return s;
  return 4096;
}

describe('B 组：零预留池、标准 MMU、合并腾空、DMA 延迟、G3 配额、队列与权限', () => {
  test('test_pool_invariants_zero_reservation', () => {
    // 分区寿命模式（G4）10,000 次随机混合操作
    runMixedStress('LIFETIME_ZONES', 'G4', 'FF', 10_000, 202501);
    // G1 与 G6 全局模式各 4,000 次随机混合操作并核对 owner=-2 守恒
    runMixedStress('GLOBAL', 'G1', 'FF', 4_000, 202502);
    runMixedStress('GLOBAL', 'G6', 'SITE', 4_000, 202503);
  }, 120_000);

  test('test_byte_conservation_identity', () => {
    for (const mode of ['LIFETIME_ZONES', 'GLOBAL', 'G3_QUOTA'] as const) {
      const groupId = mode === 'GLOBAL' ? 'G6' : mode === 'G3_QUOTA' ? 'G3' : 'G4';
      const poolMode = mode;
      const mem = new MemoryManager(4096, makeDeps({
        poolMode,
        decideAllocation: (req: KernelAllocRequest) => fixedDecision(req.pid % 2 === 0 ? 'Z_NORMAL' : 'Z_FAST', 'UNKNOWN'),
      }), { groupId, kConfig: 3 });

      const sizes = [40, 100, 200, 400, 900, 1800];
      const liveIds: number[] = [];
      for (let i = 0; i < 120; i += 1) {
        const size = sizes[i % sizes.length]!;
        const out = mem.sysAlloc(makeReq(1 + (i % 3), size, { creatorUtid: i % 2 === 0 ? i + 1 : null, isShared: i % 11 === 0, tick: i }));
        if (out.ok) liveIds.push(out.blockId);
      }
      // 部分释放制造 Slab 页内空槽与对齐尾差
      for (let i = 0; i < liveIds.length; i += 3) {
        const id = liveIds[i]!;
        mem.sysFree(1, 1, null, id, 200 + i); // 部分会因权限失败，下面用内部统一出口清理
        const b = mem.getBlock(id)!;
        if (!b.freed) mem.kernelFreeInternal(id, 201 + i, 'EXIT_RECLAIM');
      }
      // 大对象独占组尾浪费、内核缓冲与栈
      for (const [pid, size, channel] of [
        [1, 3000, 'BUSINESS'], [1, 5000, 'BUSINESS'], [2, 70000, 'BUSINESS'],
        [0, 4096, 'KERNEL_BUFFER'], [0, 4096, 'KERNEL_BUFFER'],
        [0, 16384, 'KERNEL_STACK'], [1, 8192, 'USER_STACK'], [2, 5000, 'KERNEL_STACK'],
      ] as const) {
        const out = mem.sysAlloc(makeReq(pid, size, { channel, isKernelOwned: channel !== 'BUSINESS' }));
        if (out.ok) liveIds.push(out.blockId);
      }
      // 释放一个栈与大对象，再补分配，核对释放与重占下仍精确守恒
      const stackOrBig = liveIds.slice(-4);
      for (const id of stackOrBig) mem.kernelFreeInternal(id, 500, 'EXIT_RECLAIM');

      for (let t = 1; t <= 64; t += 1) mem.onTick(t);
      const snap = mem.getMetricsSnapshot();
      const breakdown = mem.getByteConservationBreakdown();
      expect(breakdown.sumBytes).toBe(16_777_216);
      expect(breakdown.totalBytes).toBe(16_777_216);
      expect(snap.sizeRoundingWasteBytes).toBe(breakdown.sizeRoundingWasteBytes);
      expect(breakdown.sizeRoundingWasteBytes).toBeGreaterThan(0);
      expect(breakdown.emptySlotBytes).toBeGreaterThan(0);
      expect(breakdown.bigTailWasteBytes).toBeGreaterThan(0);
      if (mode === 'G3_QUOTA') {
        expect(breakdown.g3PrivateFreeBytes).toBeGreaterThan(0);
        expect(breakdown.freePoolBytes).toBe(0);
      } else {
        expect(breakdown.g3PrivateFreeBytes).toBe(0);
        expect(breakdown.freePoolBytes).toBeGreaterThan(0);
      }
      expect(mem.verifyInvariants('deep')).toEqual([]);
    }
  });

  test('test_empty_zone_owns_zero_pages', () => {
    const mem = new MemoryManager(4096, makeDeps({
      decideAllocation: () => fixedDecision('Z_FAST', 'FAST'),
    }), { groupId: 'G4', kConfig: 3 });
    for (const z of mem.getZoneSummaries()) {
      expect(z.ownedCount).toBe(0);
      expect(z.slabPageCount).toBe(0);
      expect(mem.getOwnedPfns(z.zoneId)).toEqual([]);
    }
    expect(mem.getFreePoolFrames()).toBe(4096);

    const ids: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const out = mem.sysAlloc(makeReq(1, 256, { tick: i }));
      expect(out.ok).toBe(true);
      ids.push(out.blockId);
    }
    const summaries = mem.getZoneSummaries();
    expect(summaries.map((s) => s.zoneId)).toEqual(['Z_FAST', 'Z_NORMAL', 'Z_SLOW']);
    expect(summaries[0]!.ownedCount).toBe(1);
    expect(summaries[1]!.ownedCount).toBe(0);
    expect(summaries[2]!.ownedCount).toBe(0);
    expect(mem.getOwnedPfns('Z_NORMAL')).toEqual([]);
    expect(mem.getOwnedPfns('Z_SLOW')).toEqual([]);
    expect(mem.getZoneOwnedFrames().Z_NORMAL).toBe(0);
    expect(mem.getZoneOwnedFrames().Z_SLOW).toBe(0);
    expect(mem.getFreePoolFrames()).toBe(4095);

    for (const id of ids) expect(mem.sysFree(1, 1, null, id, 50)).toBe(true);
    expect(mem.getZoneSummaries().every((s) => s.ownedCount === 0)).toBe(true);
    expect(mem.getFreePoolFrames()).toBe(4096);
    expect(mem.verifyInvariants('deep')).toEqual([]);
  });

  test('test_standard_mmu_no_byteoffset_in_pte', () => {
    const mem = new MemoryManager(4096, makeDeps(), { groupId: 'G4' });
    const ids: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const out = mem.sysAlloc(makeReq(7, 1024, { allocSiteId: 's-mmu', tick: i + 1 }));
      expect(out.ok).toBe(true);
      ids.push(out.blockId);
    }
    // 同一页 4 槽，偏移精确为 0/1024/2048/3072
    const blocks = ids.map((id) => mem.getBlock(id)!);
    const pfn = blocks[0]!.pfns[0]!;
    const vpn = blocks[0]!.vpnBase;
    const offsets = blocks.map((b) => b.vaddr % 4096).sort((a, b) => a - b);
    expect(offsets).toEqual([0, 1024, 2048, 3072]);
    for (const b of blocks) {
      expect(b.pfns[0]).toBe(pfn);
      expect(b.vpnBase).toBe(vpn);
      expect(b.vpnCount).toBe(1);
      expect(b.vaddr).toBe(vpn * 4096 + b.slotIndex * 1024);
      const pte = mem.getProcessPageTable(7).pageTable.get(b.vpnBase)!;
      expect(pte.pfn).toBe(pfn);
      expect(Object.keys(pte).sort()).toEqual(['pfn', 'refCount', 'vpn', 'zoneTag']);
      expect(Object.prototype.hasOwnProperty.call(pte, 'byteOffsetInPage')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(pte, 'blockId')).toBe(false);
      const pa = pte.pfn * 4096 + (b.vaddr % 4096);
      expect(pa).toBe(pfn * 4096 + b.slotIndex * 1024);
      expect(mem.getBlockLocation(b.blockId)?.vaddr).toBe(b.vaddr);
    }
    expect(mem.getProcessPageTable(7).pageTable.get(vpn)!.refCount).toBe(4);
    expect(mem.verifyInvariants('deep')).toEqual([]);
  });

  test('test_defrag_unmaps_old_vpn_and_recycles_pte', () => {
    const mem = new MemoryManager(4096, makeDeps(), { groupId: 'G4' });
    const built = buildSlabPagesWithLiveCounts(mem, 1, 1024, [2, 2, 2]);
    expect(built.length).toBe(3);
    expect(mem.getSlabPages().filter((p) => p.pageKind === 'USER_PRIVATE').length).toBe(3);

    const handle1 = mem.getProcessPageTable(1);
    const oldPfn = built[0]!.pfn;
    const oldVpn = built[0]!.vpn;
    expect(handle1.pfnToVpn.get(oldPfn)).toBe(oldVpn);

    const report = mem.compact('Z_NORMAL', 16, 1, false);
    expect(report.reclaimedPages).toBeGreaterThanOrEqual(1);
    expect(report.movedSlots).toBeGreaterThanOrEqual(2);
    expect(report.cpuTicksSpent).toBe(2 * report.movedSlots);

    // 源页 vpn 已从正向/反向表删除，位图位清零，旧 pfn 回公共 FreePool 且无任何 PTE
    expect(mem.getSlabPage(oldPfn)).toBeUndefined();
    expect(handle1.pageTable.has(oldVpn)).toBe(false);
    expect(handle1.pfnToVpn.has(oldPfn)).toBe(false);
    const bitIdx = oldVpn - 1; // 私有位图 bit i 对应 vpn = i + 1
    expect(((handle1.vpnBitmap[Math.floor(bitIdx / 32)]! >>> (bitIdx % 32)) & 1)).toBe(0);
    expect(mem.owner[oldPfn]).toBe(-1);
    expect(mem.getRenderSnapshot().zoneIndex[oldPfn]).toBe(255);
    for (const pte of handle1.pageTable.values()) expect(pte.pfn).not.toBe(oldPfn);
    for (const pte of mem.kernelPageTable.values()) expect(pte.pfn).not.toBe(oldPfn);
    for (const pte of mem.kernelSharedPageTable.values()) expect(pte.pfn).not.toBe(oldPfn);

    // 所有仍非空 Slab 页 PTE.refCount === liveSlots
    for (const page of mem.getSlabPages()) {
      const pte = handle1.pageTable.get(handle1.pfnToVpn.get(page.pfn)!)!;
      expect(pte.refCount).toBe(page.liveSlots);
    }

    // 另一进程领用物理片：oldPfn 是当前 FreePool 最小 pfn（0），必被 pid=2 新页领用
    const otherOut = mem.sysAlloc(makeReq(2, 1024, { tick: 500 }));
    expect(otherOut.ok).toBe(true);
    const b2 = mem.getBlock(otherOut.blockId)!;
    expect(b2.pfns[0]).toBe(oldPfn);
    const handle2 = mem.getProcessPageTable(2);
    expect(handle2.pfnToVpn.get(oldPfn)).toBe(b2.vpnBase);
    expect(handle2.pageTable.get(b2.vpnBase)?.pfn).toBe(oldPfn);
    expect(handle1.pageTable.has(b2.vpnBase) || Array.from(handle1.pageTable.values()).some((p) => p.pfn === oldPfn)).toBe(false);
    expect(mem.verifyInvariants('deep')).toEqual([]);
  });

  test('test_dma_pin_refcount_concurrent', () => {
    const mem = new MemoryManager(4096, makeDeps(), { groupId: 'G4' });
    const a = mem.sysAlloc(makeReq(3, 1024, { tick: 1 })).blockId;
    const b = mem.sysAlloc(makeReq(3, 1024, { tick: 2 })).blockId;
    const ba = mem.getBlock(a)!;
    const bb = mem.getBlock(b)!;
    const pfn = ba.pfns[0]!;
    const page = mem.getSlabPage(pfn)!;
    expect(bb.pfns[0]).toBe(pfn);
    expect(page.pinnedSlotCount).toBe(0);

    expect(mem.pinBufferForDma(a, 3)).toBe(true);
    expect(mem.pinBufferForDma(b, 3)).toBe(true);
    expect(page.pinnedSlotCount).toBe(2);

    mem.completeDmaIo(a, pfn, 4); // A 完成，B 仍在 DMA 中
    expect(ba.dmaPinCount).toBe(0);
    expect(page.pinnedSlotCount).toBe(1);

    const vaBefore = bb.vaddr;
    const paBefore = bb.pfns[0];
    const report = mem.compact('ALL', 16, 3, true);
    expect(report.movedSlots).toBe(0); // 页内仍有 pinnedSlotCount=1，整页禁搬
    expect(bb.vaddr).toBe(vaBefore);
    expect(bb.pfns[0]).toBe(paBefore);
    expect(mem.getSlabPage(pfn)).toBeDefined();

    // 同块重复 pin 两次，计数为 2，pinnedSlotCount 只加一次；两次完成后归 0
    expect(mem.pinBufferForDma(a, 5)).toBe(true); // A dmaPinCount 0->1
    expect(mem.pinBufferForDma(a, 5)).toBe(true); // A dmaPinCount 1->2
    expect(ba.dmaPinCount).toBe(2);
    expect(page.pinnedSlotCount).toBe(2); // B(1) + A(1) = 2，不因 A 重复 pin 变成 3

    mem.completeDmaIo(a, pfn, 6);
    expect(ba.dmaPinCount).toBe(1);
    expect(page.pinnedSlotCount).toBe(2);
    mem.completeDmaIo(a, pfn, 7);
    expect(ba.dmaPinCount).toBe(0);
    expect(page.pinnedSlotCount).toBe(1);

    mem.completeDmaIo(b, pfn, 8);
    expect(page.pinnedSlotCount).toBe(0);
    expect(mem.verifyInvariants('deep')).toEqual([]);
  });

  test('test_dma_inflight_free_and_exit_safety', () => {
    // 主流程：sys_free 拒绝 → 进程退出转延迟 → 私有先收尾销毁私有表 → 共享后收尾仍正常
    const mem = new MemoryManager(4096, makeDeps(), { groupId: 'G4' });
    const privateC = mem.sysAlloc(makeReq(10, 512, { creatorUtid: 3, tick: 1 })).blockId;
    const privateE = mem.sysAlloc(makeReq(10, 512, { creatorUtid: 3, tick: 2 })).blockId;
    const sharedS = mem.sysAlloc(makeReq(10, 512, { isShared: true, creatorUtid: 3, tick: 3 })).blockId;
    const sharedKeep = mem.sysAlloc(makeReq(10, 512, { isShared: true, creatorUtid: 3, tick: 4 })).blockId;

    expect(mem.pinBufferForDma(privateC, 5)).toBe(true);
    expect(mem.pinBufferForDma(sharedS, 5)).toBe(true);
    const handle = mem.getProcessPageTable(10);

    const busyBefore = mem.getMetricsSnapshot().busyFreeCount;
    expect(mem.sysFree(10, 10, 3, privateC, 6)).toBe(false);
    expect(mem.getMetricsSnapshot().busyFreeCount).toBe(busyBefore + 1);
    expect(mem.getBlock(privateC)!.pendingExitReclaim).toBe(false);
    expect(mem.getBlock(privateC)!.handleHolders.has('10:u3')).toBe(true);

    // 共享块先推入队列验证进程退出绝不清队列桶
    expect(mem.pushQueue('keepq', '10:u3', sharedKeep, 7).ok).toBe(true);
    mem.releaseProcessResources(10, 8);

    const bc = mem.getBlock(privateC)!;
    expect(bc.pendingExitReclaim).toBe(true);
    expect(bc.freed).toBe(false);
    expect(bc.handleHolders.has('KERNEL:DEFERRED_RECLAIM')).toBe(true);
    expect(mem.getHolderBlockCount('10:u3')).toBe(0);
    expect(handle.deferredMappingCount).toBe(1); // 仅私有 C 计入，共享 S 不计入
    expect(handle.isZombie).toBe(true);
    expect(handle.isDestroyed).toBe(false);

    const bs = mem.getBlock(sharedS)!;
    expect(bs.pendingExitReclaim).toBe(true);
    expect(bs.handleHolders.has('KERNEL:DEFERRED_RECLAIM')).toBe(true);
    expect(mem.getBlock(privateE)!.freed).toBe(true);
    expect(mem.getBlock(sharedKeep)!.freed).toBe(false); // 队列持有块不被进程退出误杀

    // 重复释放已延迟块幂等不重复累加计数
    expect(mem.kernelFreeInternal(privateC, 9, 'EXIT_RECLAIM')).toBe(false);
    expect(handle.deferredMappingCount).toBe(1);

    // 先完成私有 C 的 IRQ1 解钉：C 释放、计数归 0、私有页表满足销毁条件即销毁
    mem.completeDmaIo(privateC, bc.pfns[0]!, 10);
    expect(bc.freed).toBe(true);
    expect(bc.pendingExitReclaim).toBe(false);
    expect(bc.handleHolders.size).toBe(0);
    expect(bc.refCount).toBe(0);
    expect(handle.deferredMappingCount).toBe(0);
    expect(handle.pageTable.size).toBe(0);
    expect(handle.pfnToVpn.size).toBe(0);
    expect(handle.isDestroyed).toBe(true);

    // 共享延迟块在私有页表已销毁后收尾：正常释放且不触碰已销毁私有表
    expect(() => mem.completeDmaIo(sharedS, bs.pfns[0]!, 11)).not.toThrow();
    expect(bs.freed).toBe(true);
    expect(bs.pendingExitReclaim).toBe(false);
    expect(mem.getDeferredBlockCount()).toBe(0);
    expect(mem.kernelSharedPageTable.size).toBeGreaterThan(0); // 仅队列持有的 sharedKeep 还在
    expect(mem.verifyInvariants('deep')).toEqual([]);

    // 补充：仅共享 DMA 延迟导致私有页表在退出时立即销毁
    const mem2 = new MemoryManager(4096, makeDeps(), { groupId: 'G4' });
    const onlyShared = mem2.sysAlloc(makeReq(20, 256, { isShared: true, tick: 1 })).blockId;
    expect(mem2.pinBufferForDma(onlyShared, 2)).toBe(true);
    const h2 = mem2.getProcessPageTable(20);
    mem2.releaseProcessResources(20, 3);
    expect(h2.isDestroyed).toBe(true);
    expect(h2.deferredMappingCount).toBe(0);
    expect(mem2.getBlock(onlyShared)!.pendingExitReclaim).toBe(true);
    const sp = mem2.getBlock(onlyShared)!.pfns[0]!;
    expect(() => mem2.completeDmaIo(onlyShared, sp, 4)).not.toThrow();
    expect(mem2.getBlock(onlyShared)!.freed).toBe(true);
    expect(mem2.getDeferredBlockCount()).toBe(0);
    expect(mem2.verifyInvariants('deep')).toEqual([]);

    // 补充：KSE 单独退出（非进程退出）对 DMA 在途私有块同样转延迟，且私有页表不置僵尸
    const mem3 = new MemoryManager(4096, makeDeps(), { groupId: 'G4' });
    const kseBlock = mem3.sysAlloc(makeReq(30, 512, { kseId: 77, tick: 1 })).blockId;
    const ksePlain = mem3.sysAlloc(makeReq(30, 512, { kseId: 77, tick: 2 })).blockId;
    expect(mem3.pinBufferForDma(kseBlock, 3)).toBe(true);
    const h3 = mem3.getProcessPageTable(30);
    mem3.releaseExitResourcesForHolder('30:77', 4);
    expect(mem3.getBlock(ksePlain)!.freed).toBe(true);
    expect(mem3.getBlock(kseBlock)!.pendingExitReclaim).toBe(true);
    expect(h3.deferredMappingCount).toBe(1);
    expect(h3.isZombie).toBe(false);
    mem3.completeDmaIo(kseBlock, 0, 5);
    expect(mem3.getBlock(kseBlock)!.freed).toBe(true);
    expect(h3.deferredMappingCount).toBe(0);
    expect(h3.isDestroyed).toBe(false); // 进程仍存活，不销毁正常空页表
    expect(mem3.verifyInvariants('deep')).toEqual([]);
  });

  test('test_zombie_page_table_until_dma_unpin', () => {
    const mem = new MemoryManager(4096, makeDeps(), { groupId: 'G4' });
    const pid = 41;
    const handle = mem.getProcessPageTable(pid);
    // 模拟 K 侧 PCB 共享引用 handle 字段（PCB 本身没有 deferredMappingCount 字段）
    const pcbLike: { pid: number; pageTable: Map<number, unknown>; pfnToVpn: Map<number, number>; vpnBitmap: Uint32Array; state: string } = {
      pid,
      pageTable: handle.pageTable,
      pfnToVpn: handle.pfnToVpn,
      vpnBitmap: handle.vpnBitmap,
      state: 'TERMINATED',
    };
    expect('deferredMappingCount' in pcbLike).toBe(false);
    const pcbKeysBefore = Object.keys(pcbLike).sort();

    // 用户栈映射进私有页表 + 两个私有业务块钉住
    const ustack = mem.sysAlloc(makeReq(pid, 8192, { channel: 'USER_STACK', tick: 1 })).blockId;
    expect(mem.getProcessPageTable(pid).pageTable.size).toBeGreaterThan(0);
    const blockC = mem.sysAlloc(makeReq(pid, 512, { tick: 2 })).blockId;
    const blockD = mem.sysAlloc(makeReq(pid, 512, { tick: 3 })).blockId;
    mem.pinBufferForDma(blockC, 4);
    mem.pinBufferForDma(blockD, 4);

    // 先走 KSE 单独退出延迟 D（不置僵尸），再走进程退出
    expect(mem.kernelFreeInternal(blockD, 5, 'EXIT_RECLAIM')).toBe(false);
    expect(handle.deferredMappingCount).toBe(1);
    mem.releaseProcessResources(pid, 6);
    expect(handle.deferredMappingCount).toBe(2);
    expect(handle.isZombie).toBe(true);
    expect(handle.isDestroyed).toBe(false);
    expect(mem.getBlock(ustack)!.freed).toBe(true); // 退出步骤①已释放用户栈
    expect(pcbLike.pageTable.size).toBeGreaterThan(0); // 仍保留延迟块的 PTE 映射
    expect(pcbLike.pfnToVpn.size).toBeGreaterThan(0);

    // 重复调用退出钩子不重复 +1
    mem.releaseProcessResources(pid, 7);
    expect(handle.deferredMappingCount).toBe(2);
    expect(handle.isZombie).toBe(true);

    // 释放非最后一块延迟块：仍不销毁
    const pd = mem.getBlock(blockD)!.pfns[0]!;
    mem.completeDmaIo(blockD, pd, 8);
    expect(handle.deferredMappingCount).toBe(1);
    expect(handle.isDestroyed).toBe(false);

    // 最后一块解钉：彻底释放、PTE 与位图清空、私有页表销毁
    const pc = mem.getBlock(blockC)!.pfns[0]!;
    mem.completeDmaIo(blockC, pc, 9);
    expect(mem.getBlock(blockC)!.freed).toBe(true);
    expect(handle.deferredMappingCount).toBe(0);
    expect(handle.pageTable.size).toBe(0);
    expect(handle.pfnToVpn.size).toBe(0);
    expect(handle.isDestroyed).toBe(true);
    expect(Array.from(handle.vpnBitmap).every((w) => w === 0)).toBe(true);
    expect(pcbLike.pageTable.size).toBe(0); // 共享引用同步为空
    expect(pcbLike.state).toBe('TERMINATED');
    expect(Object.keys(pcbLike).sort()).toEqual(pcbKeysBefore); // M 不往 PCB 塞字段也不改 PCB 状态
    expect(mem.verifyInvariants('deep')).toEqual([]);
  });

  test('test_defrag_safety_and_real_cpu_cost', () => {
    const hostKseId = 55;
    const ucbObj = { utid: 999, debtTicks: 0 };

    // ① 常规 compact 真扣调用方 KSE 债务：cost=2*movedSlots，CompactReport 是增量、MetricsSnapshot 是累计
    const kseDebts = new Map<number, number>();
    const chargedKseIds: number[] = [];
    let totalKernelDebt = 0;
    const mem = new MemoryManager(4096, makeDeps({
      getPolicySwitches: () => allSwitches(true, { enable_compaction: true, enable_anchor_bind: false }),
    }), { groupId: 'G4' });
    mem.setKernelDebtHooks({
      chargeKseDebt: (kseId, ticks) => {
        chargedKseIds.push(kseId);
        kseDebts.set(kseId, (kseDebts.get(kseId) ?? 0) + ticks);
      },
      addKernelDebtTotal: (ticks) => { totalKernelDebt += ticks; },
    });

    buildSlabPagesWithLiveCounts(mem, 1, 512, [2, 6], {});
    const beforeSnap = mem.getMetricsSnapshot();
    const report = mem.compact('Z_NORMAL', 16, hostKseId, false);
    expect(report.movedSlots).toBe(2);
    expect(report.reclaimedPages).toBe(1);
    expect(report.cpuTicksSpent).toBe(4);
    expect(chargedKseIds).toEqual([hostKseId]);
    expect(kseDebts.get(hostKseId)).toBe(4);
    expect(totalKernelDebt).toBe(4);
    expect(ucbObj.debtTicks).toBe(0);
    const afterSnap = mem.getMetricsSnapshot();
    expect(afterSnap.movedSlots - beforeSnap.movedSlots).toBe(report.movedSlots);
    expect(afterSnap.compactCpuTicksSpent - beforeSnap.compactCpuTicksSpent).toBe(report.cpuTicksSpent);
    expect(afterSnap.compactCpuTicksSpent).toBe(2 * afterSnap.movedSlots);
    expect(afterSnap.kernelDebtTicksTotal).toBe(4);

    // 单次最多腾空页数上限 maxReclaimPages：再补 4 页半满也只允许腾空 ≤1 页
    buildSlabPagesWithLiveCounts(mem, 1, 1024, [2, 2, 2, 3, 4], {});
    const capped = mem.compact('Z_NORMAL', 1, hostKseId, true);
    expect(capped.reclaimedPages).toBeLessThanOrEqual(1);
    expect(mem.verifyInvariants('deep')).toEqual([]);

    // ② ULT 通过 sysAlloc 缺片救急触发紧急合并：默认传 req.kseId（宿主 KSE）扣债务，绝不拿 creatorUtid 当 KSE id
    const makeRescueMem = () => {
      const m = new MemoryManager(64, makeDeps({
        getPolicySwitches: () => allSwitches(true, { enable_compaction: true, enable_anchor_bind: false }),
      }), { groupId: 'G4' });
      buildSlabPagesWithLiveCounts(m, 1, 512, [2, 2, 2, 2], {});
      let filled = 0;
      while (m.getFreePoolFrames() > 0 && filled < 200) {
        const out = m.sysAlloc(makeReq(9, 4096, { channel: 'KERNEL_BUFFER', tick: filled }));
        if (!out.ok) break;
        filled += 1;
      }
      expect(m.getFreePoolFrames()).toBe(0);
      return m;
    };

    const normalUcb = makeRescueMem();
    const normalCharges: Array<[number, number]> = [];
    let normalTotalAdded = 0;
    normalUcb.setKernelDebtHooks({
      chargeKseDebt: (k, t) => normalCharges.push([k, t]),
      addKernelDebtTotal: (t) => { normalTotalAdded += t; },
    });
    const normalOut = normalUcb.sysAlloc(makeReq(2, 1024, { kseId: hostKseId, creatorUtid: ucbObj.utid, tick: 500 }));
    expect(normalOut.ok).toBe(true);
    expect(normalOut.decision?.reasonCode).toBe('RC_DEFRAG_RESCUE');
    expect(normalCharges.length).toBe(1);
    expect(normalCharges[0]![0]).toBe(hostKseId); // 扣的是宿主 KSE 55 而非 UCB utid 999
    expect(normalCharges[0]![1]).toBeGreaterThan(0);
    expect(normalCharges[0]![1]).toBe(2 * normalUcb.getMetricsSnapshot().movedSlots);
    expect(normalTotalAdded).toBe(normalCharges[0]![1]); // 内核总账恰好加一次同额 cost
    expect(normalUcb.getMetricsSnapshot().kernelDebtTicksTotal).toBe(normalTotalAdded);

    // ③ skipKseDebtCharge: true 时不调 chargeKseDebt，但 addKernelDebtTotal 照加 cost
    const skipMem = makeRescueMem();
    const skipCalls: Array<[number, number]> = [];
    let skipTotalAdded = 0;
    skipMem.setKernelDebtHooks({
      chargeKseDebt: (k, t) => skipCalls.push([k, t]),
      addKernelDebtTotal: (t) => { skipTotalAdded += t; },
    });
    const skipOut = skipMem.sysAlloc(
      makeReq(2, 1024, { kseId: hostKseId, creatorUtid: ucbObj.utid, tick: 600 }),
      { skipKseDebtCharge: true },
    );
    expect(skipOut.ok).toBe(true);
    expect(skipOut.decision?.reasonCode).toBe('RC_DEFRAG_RESCUE');
    expect(skipCalls.length).toBe(0);
    expect(skipTotalAdded).toBeGreaterThan(0);
    expect(skipTotalAdded).toBe(2 * skipMem.getMetricsSnapshot().movedSlots);
    expect(skipTotalAdded).toBe(skipMem.getMetricsSnapshot().compactCpuTicksSpent);
    expect(ucbObj.debtTicks).toBe(0);
    expect(skipMem.getMetricsSnapshot().kernelDebtTicksTotal).toBe(skipTotalAdded);
    expect(skipMem.verifyInvariants('deep')).toEqual([]);
  });

  test('test_defrag_excludes_kernel_mapping', () => {
    const mem = new MemoryManager(4096, makeDeps(), { groupId: 'G4' });
    // 共享半满 Slab 页（liveSlots=2/totalSlots=8，满足非共享以外的所有半满形态但 pageKind=USER_SHARED）
    const sharedIds: number[] = [];
    for (let i = 0; i < 2; i += 1) {
      const out = mem.sysAlloc(makeReq(5, 512, { isShared: true, tick: i }));
      sharedIds.push(out.blockId);
    }
    const sharedB0 = mem.getBlock(sharedIds[0]!)!;
    const sharedPfn = sharedB0.pfns[0]!;
    const sharedVaddr = sharedB0.vaddr;
    expect(mem.getSlabPage(sharedPfn)!.pageKind).toBe('USER_SHARED');

    // 私有半满页对照（2/8 活槽，外加另一页 5/8 活槽提供目标空槽）
    buildSlabPagesWithLiveCounts(mem, 5, 512, [2, 5]);

    const report = mem.compact('ALL', 16, 5, false);
    expect(report.movedSlots).toBeGreaterThan(0); // 私有半满页被正常合并
    expect(mem.getSlabPage(sharedPfn)).toBeDefined();
    expect(sharedB0.vaddr).toBe(sharedVaddr);
    expect(sharedB0.pfns[0]).toBe(sharedPfn);
    expect(mem.getBlock(sharedIds[1]!)!.pfns[0]).toBe(sharedPfn);
    expect(mem.kernelSharedPageTable.get(sharedB0.vpnBase)?.pfn).toBe(sharedPfn);

    // G6 全局合并忽略传入 targetZone（如传不存在的区名），跨区名限制在全局池内归并
    const g6 = new MemoryManager(4096, makeDeps({
      poolMode: 'GLOBAL',
      getPolicySwitches: () => allSwitches(true, { enable_compaction: true, enable_context_cluster: true }),
    }), { groupId: 'G6', globalMode: 'SITE' });
    buildSlabPagesWithLiveCounts(g6, 7, 1024, [1, 1, 3], {});
    const g6Report = g6.compact('Z_FAST', 16, 7, true); // 故意传分区名，G6 全局分支应忽略
    expect(g6Report.movedSlots).toBeGreaterThan(0);
    expect(g6.getZoneSummaries()).toEqual([]);
    expect(g6.verifyInvariants('deep')).toEqual([]);
    expect(mem.verifyInvariants('deep')).toEqual([]);
  });

  test('test_kernel_shared_page_table_and_queue_transfer', () => {
    const mem = new MemoryManager(4096, makeDeps(), { groupId: 'G4' });
    const out = mem.sysAlloc(makeReq(1, 300, { isShared: true, creatorUtid: 2, kseId: 1, tick: 1 }));
    expect(out.ok).toBe(true);
    const b = mem.getBlock(out.blockId)!;
    const vpn = b.vpnBase;
    const pfn = b.pfns[0]!;
    expect(vpn).toBeGreaterThanOrEqual(700_000);
    expect(vpn).toBeLessThanOrEqual(999_999);
    expect(mem.kernelSharedPageTable.has(vpn)).toBe(true);
    expect(mem.shmPfnToVpn.get(pfn)).toBe(vpn);
    expect(mem.kernelSharedPageTable.get(vpn)!.zoneTag).toBeDefined();
    expect(mem.getProcessPageTable(1).pageTable.has(vpn)).toBe(false);
    expect(mem.kernelPfnToVpn.has(pfn)).toBe(false);

    const vaddrOriginal = b.vaddr;
    expect(mem.pushQueue('mq', '1:u2', b.blockId, 2).ok).toBe(true);
    expect(b.handleHolders.size).toBe(1);
    expect(b.refCount).toBe(1);
    expect(b.handleHolders.has('QUEUE:mq')).toBe(true);

    const popped = mem.popQueueForReceiver('mq', '2:u5', 2, 3);
    expect(popped.status).toBe('OK');
    expect(popped.blockId).toBe(b.blockId);
    expect(b.handleHolders.has('2:u5')).toBe(true);
    expect(b.vaddr).toBe(vaddrOriginal);
    expect(mem.kernelSharedPageTable.get(vpn)?.pfn).toBe(pfn);

    // 接收方进程 2 持有唯一标签后可成功 sysFree 释放共享块
    expect(mem.sysFree(2, 20, 5, b.blockId, 4)).toBe(true);
    expect(b.freed).toBe(true);
    expect(b.handleHolders.size).toBe(0);
    expect(mem.kernelSharedPageTable.has(vpn)).toBe(false);
    expect(mem.shmPfnToVpn.has(pfn)).toBe(false);
    expect(mem.getSlabPage(pfn)).toBeUndefined(); // 共享 Slab 页腾空即回收
    expect(mem.owner[pfn]).toBe(-1);
    expect(mem.verifyInvariants('deep')).toEqual([]);
  });

  test('test_defrag_excludes_self_and_two_phase_plan', () => {
    // ① 只有一个非满私有页：movedSlots=0 不抛错（源页排除自身）
    const single = new MemoryManager(4096, makeDeps(), { groupId: 'G4' });
    buildSlabPagesWithLiveCounts(single, 1, 512, [3], {});
    const r1 = single.compact('ALL', 16, 1, false);
    expect(r1.movedSlots).toBe(0);
    expect(r1.reclaimedPages).toBe(0);

    // ② 源页 4 活槽（256B 档 totalSlots=16，liveSlots=4 满足 4*2<=16）但目标页空槽总数仅 2：跳过不半成品搬移
    const insufficient = new MemoryManager(4096, makeDeps(), { groupId: 'G4' });
    const builtIns = buildSlabPagesWithLiveCounts(insufficient, 2, 256, [4, 14], {});
    const sourceBefore = insufficient.getSlabPage(builtIns[0]!.pfn)!;
    const slotsSnapshot = Array.from(sourceBefore.slotBlocks);
    const vaddrsBefore = builtIns[0]!.liveBlockIds.map((id) => insufficient.getBlock(id)!.vaddr);
    const costBefore = insufficient.getMetricsSnapshot().compactCpuTicksSpent;
    const r2 = insufficient.compact('ALL', 16, 2, false);
    expect(r2.movedSlots).toBe(0);
    expect(sourceBefore.liveSlots).toBe(4); // 源页 liveSlots 原封不动
    expect(Array.from(sourceBefore.slotBlocks)).toEqual(slotsSnapshot);
    expect(builtIns[0]!.liveBlockIds.map((id) => insufficient.getBlock(id)!.vaddr)).toEqual(vaddrsBefore);
    expect(insufficient.getMetricsSnapshot().compactCpuTicksSpent).toBe(costBefore); // 未发生搬移不扣 CPU

    // ③ 64B 档 liveSlots=16/64 被源筛选选中并能合并腾空
    const c64 = new MemoryManager(4096, makeDeps(), { groupId: 'G4' });
    const built64 = buildSlabPagesWithLiveCounts(c64, 3, 64, [16, 48], {});
    const r3 = c64.compact('ALL', 16, 3, false);
    expect(c64.getSlabPage(built64[0]!.pfn) === undefined || c64.getSlabPage(built64[1]!.pfn) === undefined).toBe(true);
    expect(r3.movedSlots).toBe(16); // 16 活槽整页搬入空 16 槽的目标页
    expect(r3.reclaimedPages).toBe(1);

    // ④ 纯函数级验证（独立合成账本）：目标页绝不属于源页集合，源与目标地址/vpn 隔离且不搬自身
    const mkSlab = (pfn: number, liveSlots: number): SlabPageInfo => ({
      pfn, ownerZone: 'Z_NORMAL', ownerPid: 8, isSharedPage: false, pageKind: 'USER_PRIVATE',
      slotSize: 1024, totalSlots: 4, liveSlots, pinnedSlotCount: 0, slotBlocks: new Int32Array(4),
      clusterSiteId: 's', pageLifeClass: 'UNKNOWN', lastTouchTick: 1,
    });
    const synSlab = new Map<number, SlabPageInfo>();
    const synBlocks = new Map<number, BlockRecord>();
    const mpt = { pageTable: new Map<number, PageTableEntry>(), pfnToVpn: new Map<number, number>(), vpnBitmap: new Uint32Array(12_500), vpnMin: 1, vpnMax: 399_999 };
    let nextSynId = 1;
    const fillPage = (pfn: number, vpn: number, count: number) => {
      const p = mkSlab(pfn, 0);
      mpt.pageTable.set(vpn, { vpn, pfn, refCount: count, zoneTag: 'Z_NORMAL' });
      mpt.pfnToVpn.set(pfn, vpn);
      for (let s = 0; s < count; s += 1) {
        const bid = nextSynId++;
        p.slotBlocks[s] = bid;
        p.liveSlots = s + 1;
        synBlocks.set(bid, {
          blockId: bid, ownerPidForMapping: 8, mappingScope: 'PROCESS', creatorKseId: 8, creatorUtid: null,
          handleHolders: new Set(['8:8']), sizeBytes: 1024, isSlabSlot: true, slotSize: 1024, slotIndex: s,
          vaddr: vpn * 4096 + s * 1024, pfns: [pfn], vpnBase: vpn, vpnCount: 1, zoneId: 'Z_NORMAL',
          isShared: false, isKernelOwned: false, isKernelStack: false, channel: 'BUSINESS', dmaPinCount: 0,
          pendingExitReclaim: false, refCount: 1, allocTick: 1, lastTouchTick: 1, anchor: null, allocSiteId: 's', freed: false,
        });
      }
      synSlab.set(pfn, p);
    };
    fillPage(10, 100, 1); // 源页 1/4 活槽
    fillPage(11, 101, 1); // 也是源页，同时能给源 10 提供目标槽
    fillPage(12, 102, 3); // 非源页（3*2=6 > 4）
    const allInitialPfnSet = new Set([10, 11, 12]);
    const seenTargets = new Set<number>();
    const res = executeTwoPhaseCompaction({
      slabPages: synSlab,
      getPrivateTable: () => mpt,
      getBlock: (id) => synBlocks.get(id),
      syncPartialIndex: () => {},
      recycleEmptyPage: (page) => { synSlab.delete(page.pfn); },
      tick: 100,
    }, { targetZone: 'Z_NORMAL', maxReclaimPages: 16, isGlobalBranch: false, enableCluster: false });
    for (const b of synBlocks.values()) {
      expect(allInitialPfnSet.has(b.pfns[0]!)).toBe(true);
      seenTargets.add(b.pfns[0]!);
    }
    expect(res.movedSlots).toBeGreaterThan(0);
    expect(res.reclaimedPages).toBeGreaterThanOrEqual(1);
    // 源页 10 腾空被回收，目标页仍持有其全部原槽加迁入槽，PTE.refCount 与 liveSlots 一致
    expect(synSlab.has(10)).toBe(false);
    for (const page of synSlab.values()) {
      expect(page.liveSlots).toBeGreaterThan(0);
      expect(mpt.pageTable.get(mpt.pfnToVpn.get(page.pfn)!)!.refCount).toBe(page.liveSlots);
    }
  });

  test('test_g3_invariants_and_byte_conservation', () => {
    runG3Stress(5_000, 777);
  }, 120_000);

  test('test_g3_fixed_quota_isolation', () => {
    const q3 = new MemoryManager(4096, makeDeps({ poolMode: 'G3_QUOTA' }), { groupId: 'G3', kConfig: 3 });
    expect(q3.getPrivateFreePfns('Z_FAST').length).toBe(1365);
    expect(q3.getPrivateFreePfns('Z_NORMAL').length).toBe(1366);
    expect(q3.getPrivateFreePfns('Z_SLOW').length).toBe(1365);
    expect(q3.getFreePoolFrames()).toBe(0);

    const q2 = new MemoryManager(4096, makeDeps({ poolMode: 'G3_QUOTA' }), { groupId: 'G3', kConfig: 2 });
    expect(q2.getPrivateFreePfns('Z_FAST').length).toBe(2048);
    expect(q2.getPrivateFreePfns('Z_SLOW').length).toBe(2048);
    expect(q2.getPrivateFreePfns('Z_NORMAL')).toEqual([]); // 非 G3 区/非 K 配置区无该池

    const q5 = new MemoryManager(4096, makeDeps({ poolMode: 'G3_QUOTA' }), { groupId: 'G3', kConfig: 5 });
    const ids5 = ['Z_UFAST', 'Z_FAST', 'Z_NORMAL', 'Z_SLOW', 'Z_USLOW'].map((z) => q5.getPrivateFreePfns(z).length);
    expect(ids5).toEqual([819, 819, 819, 819, 820]);

    // 彻底耗尽 Z_FAST 私有池（4096B 独占 Frame-Group 每块恰耗 1 片），验证绝不跨区借用且他区私有池不变
    const iso = new MemoryManager(4096, makeDeps({
      poolMode: 'G3_QUOTA',
      decideAllocation: () => fixedDecision('Z_FAST', 'UNKNOWN'),
    }), { groupId: 'G3', kConfig: 3 });
    for (let i = 0; i < 1365; i += 1) {
      const out = iso.sysAlloc(makeReq(1, 4096, { tick: i }));
      expect(out.ok).toBe(true);
    }
    expect(iso.getPrivateFreePfns('Z_FAST').length).toBe(0);
    expect(iso.getOwnedPfns('Z_FAST').length).toBe(1365);
    expect(iso.getPrivateFreePfns('Z_NORMAL').length).toBe(1366);
    expect(iso.getPrivateFreePfns('Z_SLOW').length).toBe(1365);

    const starveOut = iso.sysAlloc(makeReq(1, 4096, { tick: 2000 }));
    expect(starveOut.ok).toBe(false); // 本区私有池耗尽直接失败，绝不借用其它区页
    expect(iso.getPrivateFreePfns('Z_NORMAL').length).toBe(1366);
    expect(iso.getPrivateFreePfns('Z_SLOW').length).toBe(1365);
    expect(iso.getFreePoolFrames()).toBe(0);
    // 其它区自己的私有池仍可正常分配
    iso.setDeps({ decideAllocation: () => fixedDecision('Z_NORMAL', 'UNKNOWN') });
    const zNormalAlloc = iso.sysAlloc(makeReq(1, 1024, { tick: 2002 }));
    expect(zNormalAlloc.ok).toBe(true);
    expect(iso.getPrivateFreePfns('Z_NORMAL').length).toBe(1365);
    expect(iso.getOwnedPfns('Z_NORMAL').length).toBe(1);
    expect(iso.verifyInvariants('deep')).toEqual([]);
  });

  test('test_stack_infrastructure_pool_not_in_business_quota', () => {
    const g3 = new MemoryManager(4096, makeDeps({ poolMode: 'G3_QUOTA' }), { groupId: 'G3', kConfig: 3 });
    const zonesIds: ZoneId[] = ['Z_FAST', 'Z_NORMAL', 'Z_SLOW'];
    const beforeCounts = zonesIds.map((z) => g3.getPrivateFreePfns(z).length);
    const rand = mulberry32(4242);

    for (let round = 0; round < 50; round += 1) {
      const stackIds: number[] = [];
      let expectedBorrowedFrames = 0;
      const n = 3 + Math.floor(rand() * 20);
      for (let i = 0; i < n; i += 1) {
        const isKernel = rand() < 0.6;
        const npages = isKernel ? 4 : 2;
        const out = g3.sysAlloc(makeReq(1 + (i % 4), npages * 4096, {
          channel: isKernel ? 'KERNEL_STACK' : 'USER_STACK',
          kseId: 10 + i,
          tick: round * 100 + i,
        }));
        expect(out.ok).toBe(true);
        stackIds.push(out.blockId);
        expectedBorrowedFrames += npages;
      }
      expect(g3.getMetricsSnapshot().stackPagesInInfrastructurePool).toBe(expectedBorrowedFrames);
      const expectedKernelStackFrames = stackIds.reduce((acc, id) => acc + (g3.getBlock(id)!.isKernelStack ? g3.getBlock(id)!.pfns.length : 0), 0);
      expect(g3.getMetricsSnapshot().kernelStackPagesUsed).toBe(expectedKernelStackFrames);
      let infraSum = 0;
      let ownedSum = 0;
      for (const s of g3.getZoneSummaries()) {
        infraSum += s.infrastructureInUseCount ?? 0;
        ownedSum += s.ownedCount;
      }
      expect(infraSum).toBe(expectedBorrowedFrames);
      expect(ownedSum).toBe(0); // 栈借用片绝不计入业务 ownedPfns
      expect(g3.getFreePoolFrames()).toBe(0);
      expect(g3.getMetricsSnapshot().stackPagesInInfrastructurePool).toBe(infraSum);
      const borrowMap = g3.getInfraBorrowCountByZone();
      expect(Object.values(borrowMap).reduce((a, b) => a + b, 0)).toBe(expectedBorrowedFrames);

      const render = g3.getRenderSnapshot();
      for (const id of stackIds) {
        const b = g3.getBlock(id)!;
        for (const pfn of b.pfns) {
          const origin = g3.getInfraOriginZone(pfn);
          expect(origin).toBeGreaterThanOrEqual(0);
          expect(g3.owner[pfn]).toBe(origin); // 借用期间 owner 不变
          expect((render.flagBits[pfn]! & 16)).not.toBe(0); // G3 基础设施借用标志位
          expect((render.flagBits[pfn]! & 8)).toBe(0); // 借用中绝不再标私有空闲
        }
      }
      expect(g3.verifyInvariants('deep')).toEqual([]);

      // 统一释放全部栈块
      for (const id of stackIds) g3.kernelFreeInternal(id, round * 100 + 90, 'EXIT_RECLAIM');
      expect(g3.getMetricsSnapshot().stackPagesInInfrastructurePool).toBe(0);
      expect(Object.values(g3.getInfraBorrowCountByZone()).every((v) => v === 0)).toBe(true);
      expect(zonesIds.map((z) => g3.getPrivateFreePfns(z).length)).toEqual(beforeCounts); // 原路归还恢复本轮借前数量
      for (let pfn = 0; pfn < 4096; pfn += 1) expect(g3.getInfraOriginZone(pfn)).toBe(-1);
      expect(g3.getFreePoolFrames()).toBe(0);
    }

    // G4 栈往返公共 FreePool 完全恢复，无空栈页滞留
    const g4 = new MemoryManager(4096, makeDeps(), { groupId: 'G4', kConfig: 3 });
    for (let round = 0; round < 50; round += 1) {
      const ids: number[] = [];
      for (let i = 0; i < 10; i += 1) {
        const out = g4.sysAlloc(makeReq(1, 16384, { channel: 'KERNEL_STACK', tick: round * 20 + i }));
        expect(out.ok).toBe(true);
        ids.push(out.blockId);
      }
      expect(g4.getFreePoolFrames()).toBe(4096 - 40);
      expect(g4.getMetricsSnapshot().kernelStackPagesUsed).toBe(40);
      for (const id of ids) g4.kernelFreeInternal(id, round * 20 + 15, 'EXIT_RECLAIM');
      expect(g4.getFreePoolFrames()).toBe(4096);
      expect(g4.getMetricsSnapshot().kernelStackPagesUsed).toBe(0);
      expect(g4.getMetricsSnapshot().stackPagesInInfrastructurePool).toBe(0);
      expect(g4.getZoneSummaries().every((s) => s.ownedCount === 0)).toBe(true);
    }
    expect(g4.verifyInvariants('deep')).toEqual([]);
  });

  test('test_queue_ipc_interface_and_holder_sync', () => {
    const mem = new MemoryManager(4096, makeDeps(), { groupId: 'G4' });
    const b1 = mem.sysAlloc(makeReq(1, 128, { kseId: 1, tick: 1 })).blockId;
    const b2 = mem.sysAlloc(makeReq(1, 128, { kseId: 1, tick: 2 })).blockId;
    const bOther = mem.sysAlloc(makeReq(9, 128, { kseId: 9, tick: 3 })).blockId;

    // ① 传入他人持有 blockId → INVALID 且 invalidFreeCount+1、原 handleHolders 不变
    const inv0 = mem.getMetricsSnapshot().invalidFreeCount;
    const badPush = mem.pushQueue('q', '1:1', bOther, 4);
    expect(badPush).toEqual({ ok: false, reason: 'INVALID' });
    expect(mem.getMetricsSnapshot().invalidFreeCount).toBe(inv0 + 1);
    expect(mem.getBlock(bOther)!.handleHolders.has('9:9')).toBe(true);
    expect(mem.getHolderBlockCount('QUEUE:q')).toBe(0);

    // 栈块入队 → INVALID
    const kstack = mem.sysAlloc(makeReq(0, 16384, { channel: 'KERNEL_STACK', tick: 4 })).blockId;
    expect(mem.pushQueue('q', '0:0', kstack, 4).reason).toBe('INVALID');

    // DMA 钉住块入队 → BUSY 且 busyFreeCount+1
    mem.pinBufferForDma(b1, 5);
    const busy0 = mem.getMetricsSnapshot().busyFreeCount;
    const busyPush = mem.pushQueue('q', '1:1', b1, 5);
    expect(busyPush).toEqual({ ok: false, reason: 'BUSY' });
    expect(mem.getMetricsSnapshot().busyFreeCount).toBe(busy0 + 1);
    mem.completeDmaIo(b1, 0, 5);

    // FIFO 与 INCOMPATIBLE 移回队尾（私有不跨进程）
    expect(mem.pushQueue('q', '1:1', b1, 6).ok).toBe(true);
    expect(mem.pushQueue('q', '1:1', b2, 6).ok).toBe(true);
    const inc0 = mem.getMetricsSnapshot().invalidFreeCount;
    const incPop = mem.popQueueForReceiver('q', '2:2', 2, 7);
    expect(incPop).toEqual({ status: 'INCOMPATIBLE', blockId: 0 });
    expect(mem.getMetricsSnapshot().invalidFreeCount).toBe(inc0 + 1);
    expect(mem.getBlock(b1)!.handleHolders.has('QUEUE:q')).toBe(true); // 不兼容项仍归队列所有
    const okPop = mem.popQueueForReceiver('q', '1:u3', 1, 8);
    expect(okPop.status).toBe('OK');
    expect(okPop.blockId).toBe(b2); // 下一次弹出的是后面原本排第二的元素（FIFO 循环移动）
    expect(mem.getBlock(b2)!.handleHolders.has('1:u3')).toBe(true);

    expect(mem.popQueueForReceiver('q', '1:u3', 1, 9)).toEqual({ status: 'OK', blockId: b1 });
    expect(mem.popQueueForReceiver('q', '1:u3', 1, 10)).toEqual({ status: 'EMPTY', blockId: 0 });

    // 清空队列回收驻留块且不增 blocksFreedCount
    const b3 = mem.sysAlloc(makeReq(3, 64, { tick: 11 })).blockId;
    mem.pushQueue('dq', '3:3', b3, 12);
    const freedCountBefore = mem.getMetricsSnapshot().blocksFreedCount;
    expect(mem.drainGlobalQueues(13)).toBe(1);
    expect(mem.getBlock(b3)!.freed).toBe(true);
    expect(mem.getHolderBlockCount('QUEUE:dq')).toBe(0);
    expect(mem.getMetricsSnapshot().blocksFreedCount).toBe(freedCountBefore);
    expect(mem.verifyInvariants('deep')).toEqual([]);
  });

  test('test_sysfree_permission_and_full_teardown', () => {
    // sys_free 权限边界与重复释放计数
    const perm = new MemoryManager(4096, makeDeps(), { groupId: 'G4' });
    const priv = perm.sysAlloc(makeReq(1, 256, { kseId: 5, creatorUtid: 3, tick: 1 })).blockId;
    const shared = perm.sysAlloc(makeReq(1, 256, { kseId: 5, creatorUtid: 3, isShared: true, tick: 2 })).blockId;
    const ustack = perm.sysAlloc(makeReq(1, 8192, { channel: 'USER_STACK', tick: 3 })).blockId;
    const kstack = perm.sysAlloc(makeReq(0, 16384, { channel: 'KERNEL_STACK', tick: 4 })).blockId;
    const kbuf = perm.sysAlloc(makeReq(0, 4096, { channel: 'KERNEL_BUFFER', isKernelOwned: true, tick: 5 })).blockId;

    const invalid0 = perm.getMetricsSnapshot().invalidFreeCount;
    expect(perm.sysFree(2, 2, null, priv, 6)).toBe(false); // 非本进程私有块
    expect(perm.sysFree(1, 5, 4, shared, 6)).toBe(false); // 共享块当前持有者标签是 1:u3 而非 1:u4
    expect(perm.sysFree(1, 5, null, ustack, 6)).toBe(false); // 栈块禁止 sys_free
    expect(perm.sysFree(0, 0, null, kstack, 6)).toBe(false); // 内核栈禁止 sys_free
    expect(perm.sysFree(1, 5, 3, kbuf, 6)).toBe(false); // 内核缓冲禁止 sys_free
    expect(perm.getMetricsSnapshot().invalidFreeCount).toBe(invalid0 + 5);

    // 跨 KSE 同进程释放私有块成功并计 crossThreadFreeCount
    const cross0 = perm.getMetricsSnapshot().crossThreadFreeCount;
    expect(perm.sysFree(1, 99, null, priv, 7)).toBe(true);
    expect(perm.getMetricsSnapshot().crossThreadFreeCount).toBe(cross0 + 1);
    // 重复释放同一已释放块：外部 sys_free 计 invalidFreeCount+1
    expect(perm.sysFree(1, 99, null, priv, 8)).toBe(false);
    expect(perm.getMetricsSnapshot().invalidFreeCount).toBe(invalid0 + 6);

    // 非 G3 全量退出清场：FreePool.size===4096、三表无残留、各桶 0、blocksFreedCount 不因 EXIT_RECLAIM 增加
    fullTeardownCheck(false);
    // G3 全量退出清场：各 privateFree 恢复原配额且公共 FreePool=0
    fullTeardownCheck(true);
    void shared; void ustack; void kstack; void kbuf;
  });

  test('test_kernel_anchor_tag_and_stack_release_guard', () => {
    /*
     * 方案 §12.1 同名四点的 03/MemoryManager 单测边界对照（按原文 ①～④ 核对）：
     *
     * ① 锚点桶归属：本用例完整覆盖。KERNEL_BUFFER 由 M 直接分配后必须只挂
     *    'KERNEL:ANCHOR'，计入同标签 holderBlocks 桶，且 isBusinessUserBlock=false。
     * ② 清扫不误杀：本用例覆盖 M 侧“发起 KSE 的 holder 桶退出清扫后，锚点缓存仍
     *    freed=false、仍留在 ANCHOR 桶”，并验证仅由 A 完成索引摘除后调
     *    kernelFreeInternal('ANCHOR_CLOSE') 才能释放。完整的“真实 IO_READ 分配 ->
     *    同进程单 KSE 退出 -> 同进程再次 sys_read 命中同一 READY 块 -> 最后 fd 关闭
     *    使 inodeOpenCount=0 并走 devices.closeAnchor 清 pageCache”跨层链路归 01/设备层，
     *    由 01_组长_架构与内核/tests/integration/integration.test.ts 的
     *    test_pagecache_eviction_no_stale_blockid 及设备层用例核对；本文件下方的
     *    test_pagecache_eviction_no_stale_blockid 只补 M 回调/开关/旧 blockId 不复用。
     * ③ 栈保护：本用例完整覆盖 M 负责部分——内核栈/用户栈均非业务块，sys_free 与
     *    PUSH_Q 两条用户通路拒绝释放/入队，invalidFreeCount 对称增加且块不动。
     * ④ waitQueue 混排 KSE/UCB：不属于 MemoryManager 单测。waitQueue、FIFO 唤醒和
     *    ExecContext 收尾由 02 的 SyncIpc 与 01 的 Kernel 总装负责，跨层混排用例应在
     *    01 内核集成测试补充，本用例不伪造 M 层接口来替代它。
     */
    const mem = new MemoryManager(32, makeDeps(), { groupId: 'G4_OURS', kConfig: 3 });
    const cache = mem.sysAlloc(makeReq(9, 4096, {
      kseId: 3, channel: 'KERNEL_BUFFER', isKernelOwned: true, tick: 1,
    }));
    expect(cache.ok).toBe(true);
    const cacheBlock = mem.getBlock(cache.blockId)!;
    // 内核页缓存/Socket 缓冲固定挂 KERNEL:ANCHOR，且绝不能被判作业务用户块进寿命滑窗。
    expect(cacheBlock.handleHolders).toEqual(new Set(['KERNEL:ANCHOR']));
    expect(cacheBlock.refCount).toBe(1);
    expect(mem.getHolderBlockCount('KERNEL:ANCHOR')).toBe(1);
    expect(mem.getHolderBlockCount('9:3')).toBe(0);
    expect(isBusinessUserBlock(cacheBlock)).toBe(false);

    // 发起申请的普通 KSE 退出只清扫其业务桶，不得把全局锚点缓存一并释放。
    expect(mem.releaseExitResourcesForHolder('9:3', 2)).toBe(0);
    expect(mem.getBlock(cache.blockId)!.freed).toBe(false);
    expect(mem.getHolderBlockCount('KERNEL:ANCHOR')).toBe(1);
    // A 侧关闭锚点并先摘除自身索引后，才可经公开内部释放入口回收该内核块。
    expect(mem.kernelFreeInternal(cache.blockId, 3, 'ANCHOR_CLOSE')).toBe(true);
    expect(mem.getBlock(cache.blockId)!.freed).toBe(true);
    expect(mem.getHolderBlockCount('KERNEL:ANCHOR')).toBe(0);

    const kernelStack = mem.sysAlloc(makeReq(2, 16384, {
      kseId: 4, channel: 'KERNEL_STACK', isKernelOwned: true, isKernelStack: true, tick: 4,
    }));
    const userStack = mem.sysAlloc(makeReq(2, 8192, {
      kseId: 5, channel: 'USER_STACK', tick: 5,
    }));
    expect(kernelStack.ok && userStack.ok).toBe(true);
    const ks = mem.getBlock(kernelStack.blockId)!;
    const us = mem.getBlock(userStack.blockId)!;
    expect(ks.isKernelOwned).toBe(true);
    expect(ks.isKernelStack).toBe(true);
    expect(us.isKernelOwned).toBe(false);
    expect(isBusinessUserBlock(ks)).toBe(false);
    expect(isBusinessUserBlock(us)).toBe(false);

    // 用户 sys_free 与 PUSH_Q 两条普通通道都必须拒绝栈块；拒绝只计 invalidFreeCount，不改变块状态。
    const invalidBefore = mem.getMetricsSnapshot().invalidFreeCount;
    expect(mem.sysFree(2, 4, null, ks.blockId, 6)).toBe(false);
    expect(mem.sysFree(2, 5, null, us.blockId, 7)).toBe(false);
    expect(mem.pushQueue('stack-forbidden', '2:5', us.blockId, 8)).toEqual({ ok: false, reason: 'INVALID' });
    expect(mem.getMetricsSnapshot().invalidFreeCount).toBe(invalidBefore + 3);
    expect(mem.getBlock(ks.blockId)!.freed).toBe(false);
    expect(mem.getBlock(us.blockId)!.freed).toBe(false);
    expect(mem.getHolderBlockCount('QUEUE:stack-forbidden')).toBe(0);
    expect(mem.verifyInvariants('deep')).toEqual([]);
  });

  test('test_pagecache_eviction_no_stale_blockid', () => {
    /*
     * A3 高压机制证据：先把公共 FreePool 精确压到 0 片，并登记可回收的干净页缓存锚点。
     * enable_anchor_bind=true 时新申请经缺片救急释放缓存并成功准入；
     * false 时完全不调用回收回调，同一压力下申请返回 RC_STARVE_FAIL。
     * 同时核对 M 侧回调边界、旧块 PTE 解绑与 blockId 永不复用。
     */
    const totalFrames = 32;
    let enabled = true;
    let reclaimCalls = 0;
    const cacheRecords: number[] = []; // 模拟 A 侧只保存自己注册的块句柄（块号），不遍历 M 内部结构
    const mem: MemoryManager = new MemoryManager(totalFrames, makeDeps({
      getPolicySwitches: () => allSwitches(true, { enable_anchor_bind: true, enable_compaction: false }),
      isAnchorReclaimEnabled: () => enabled,
      reclaimCleanPageCache: (maxPages: number) => {
        reclaimCalls += 1;
        if (!enabled) return 0;
        let freed = 0;
        while (freed < maxPages && cacheRecords.length > 0) {
          const bid = cacheRecords.shift()!;
          const b = mem.getBlock(bid);
          if (!b || b.freed) continue;
          const ok = mem.kernelFreeInternal(bid, 10, 'CACHE_LRU');
          if (ok) freed += 1;
        }
        return freed;
      },
    }), { groupId: 'G4' });

    // 用内核缓存块占满全部 32 物理片（其中一部分登记为页缓存块，一部分锚点常驻）
    for (let i = 0; i < totalFrames; i += 1) {
      const out = mem.sysAlloc(makeReq(0, 4096, { channel: 'KERNEL_BUFFER', isKernelOwned: true, tick: i }));
      expect(out.ok).toBe(true);
      expect(mem.getBlock(out.blockId)!.handleHolders.has('KERNEL:ANCHOR')).toBe(true);
      if (i % 2 === 0) cacheRecords.push(out.blockId); // 一半作为干净可驱逐页缓存登记在 A 侧
    }
    expect(mem.getFreePoolFrames()).toBe(0);
    const evictedId = cacheRecords[0]!;
    const evictedPfn = mem.getBlock(evictedId)!.pfns[0]!;
    expect(mem.kernelPfnToVpn.has(evictedPfn)).toBe(true);

    // FreePool 空时申请新业务 Slab 页：触发 LRU 回收腾出整片成功分配
    const alloc = mem.sysAlloc(makeReq(1, 1024, { tick: 20 }));
    expect(alloc.ok).toBe(true);
    expect(reclaimCalls).toBeGreaterThan(0);
    expect(alloc.decision?.reasonCode).toBe('RC_DEFRAG_RESCUE');
    expect(mem.getBlock(evictedId)!.freed).toBe(true);
    // 旧物理片已从内核页表解绑（内核页表反查表不再指向它），被新用户页在私有表中重新合法映射
    expect(mem.kernelPfnToVpn.has(evictedPfn)).toBe(false);
    for (const pte of mem.kernelPageTable.values()) expect(pte.pfn).not.toBe(evictedPfn);
    expect(mem.getProcessPageTable(1).pfnToVpn.get(evictedPfn)).toBe(alloc.blockId >= 0 ? mem.getBlock(alloc.blockId)!.vpnBase : -1);
    // 新块有全新 blockId，旧 blockId 记录永久保持 freed（无陈旧 blockId 复用）
    expect(alloc.blockId).not.toBe(evictedId);
    expect(mem.getBlock(alloc.blockId)!.freed).toBe(false);
    expect(mem.getBlock(evictedId)!.freed).toBe(true);

    // 开关 enable_anchor_bind=false 时不调用 LRU 回收
    enabled = false;
    const memOff = new MemoryManager(4, makeDeps({
      getPolicySwitches: () => allSwitches(true, { enable_anchor_bind: false, enable_compaction: false }),
      isAnchorReclaimEnabled: () => false,
      reclaimCleanPageCache: () => {
        reclaimCalls += 1;
        return 0;
      },
    }), { groupId: 'G4' });
    // 用 4 个私有 Slab 满页耗尽 4 帧（每页 64B*64 槽太占块，用 4096B 内核缓冲占满再释放锚点? 内核缓冲可驱逐；直接用 4 个不同尺寸独占组? 
    // 使用 4 块 2048B 会两两同页；改用 size=4096 的 4 个私有 Frame-Group 业务块各占 1 帧）
    for (let i = 0; i < 4; i += 1) {
      const r = memOff.sysAlloc(makeReq(1, 4096, { tick: i }));
      expect(r.ok).toBe(true);
    }
    expect(memOff.getFreePoolFrames()).toBe(0);
    const callsBefore = reclaimCalls;
    const starved = memOff.sysAlloc(makeReq(1, 4096, { tick: 10 }));
    expect(starved.ok).toBe(false);
    expect(starved.decision?.reasonCode).toBe('RC_STARVE_FAIL');
    expect(reclaimCalls).toBe(callsBefore); // enable_anchor_bind=false 一次 LRU 都没调
    const m0 = memOff.getMetricsSnapshot();
    expect(m0.oomRejectCount).toBe(0); // sysAlloc 底层失败只加 initialStarve，不加 oomReject
    expect(m0.initialStarveCount).toBeGreaterThan(0);
    memOff.recordMacroOomReject(4096);
    const m1 = memOff.getMetricsSnapshot();
    expect(m1.oomRejectCount).toBe(m0.oomRejectCount + 1);
    expect(m1.oomRejectBig).toBe(m0.oomRejectBig + 1);
    expect(memOff.verifyInvariants('deep')).toEqual([]);
    expect(mem.verifyInvariants('deep')).toEqual([]);
  });
});

describe('D 组中纯内存层契约用例', () => {
  test('test_holder_blocks_reverse_index_and_overwrite_exit', () => {
    const mem = new MemoryManager(4096, makeDeps(), { groupId: 'G4' });
    const tagA = '1:5';
    const a = mem.sysAlloc(makeReq(1, 256, { kseId: 5, tick: 1 })).blockId;
    const b = mem.sysAlloc(makeReq(1, 256, { kseId: 5, tick: 2 })).blockId;
    const sharedC = mem.sysAlloc(makeReq(1, 256, { kseId: 5, isShared: true, tick: 3 })).blockId;
    const pinnedD = mem.sysAlloc(makeReq(1, 256, { kseId: 5, tick: 4 })).blockId;
    const sharedD2 = mem.sysAlloc(makeReq(1, 128, { kseId: 5, isShared: true, tick: 6 })).blockId;
    expect(mem.getHolderBlockCount(tagA)).toBe(5);

    // B 迁往 QUEUE 桶：原标签桶立即移除
    expect(mem.pushQueue('hq', tagA, b, 5).ok).toBe(true);
    expect(mem.getHolderBlockCount('QUEUE:hq')).toBe(1);
    expect(mem.getHolderBlockCount(tagA)).toBe(4);

    // 共享 D2 推入另一队列 'hq2' 后被另一进程弹出迁往 '2:u1' 桶：原标签桶与 QUEUE:hq2 桶同步清除
    expect(mem.pushQueue('hq2', tagA, sharedD2, 7).ok).toBe(true);
    expect(mem.popQueueForReceiver('hq2', '2:u1', 2, 8).blockId).toBe(sharedD2);
    expect(mem.getHolderBlockCount('QUEUE:hq2')).toBe(0);
    expect(mem.getHolderBlockCount('2:u1')).toBe(1);
    expect(mem.getHolderBlockCount('QUEUE:hq')).toBe(1); // 只剩 B
    expect(mem.getHolderBlockCount(tagA)).toBe(3); // a, sharedC, pinnedD

    // pinnedD 钉住后先单独转延迟（模拟别处触发的退出释放），它立即从 tagA 桶挪到 KERNEL:DEFERRED_RECLAIM
    expect(mem.pinBufferForDma(pinnedD, 9)).toBe(true);
    expect(mem.kernelFreeInternal(pinnedD, 9, 'EXIT_RECLAIM')).toBe(false);
    expect(mem.getHolderBlockCount(tagA)).toBe(2); // 只剩 a 与 sharedC
    expect(mem.getHolderBlockCount('KERNEL:DEFERRED_RECLAIM')).toBe(1);
    expect(mem.getHolderBlockCount('2:u1')).toBe(1);
    expect(mem.getHolderBlockCount('QUEUE:hq')).toBe(1);

    // KSE 5 退出快照遍历：只释放退出时仍在 '1:5' 桶的 a 与 sharedC，绝不误释放已迁往其它桶的 B、D2、pinnedD
    const freedCountBefore = mem.getMetricsSnapshot().blocksFreedCount;
    const released = mem.releaseExitResourcesForHolder(tagA, 10);
    expect(released).toBe(2);
    expect(mem.getBlock(a)!.freed).toBe(true);
    expect(mem.getBlock(sharedC)!.freed).toBe(true);
    expect(mem.getBlock(b)!.freed).toBe(false); // 在 QUEUE 桶中安全存活
    expect(mem.getBlock(b)!.handleHolders.has('QUEUE:hq')).toBe(true);
    expect(mem.getBlock(sharedD2)!.freed).toBe(false); // 在新持有者 2:u1 桶中安全存活
    expect(mem.getBlock(sharedD2)!.handleHolders.has('2:u1')).toBe(true);
    expect(mem.getBlock(pinnedD)!.pendingExitReclaim).toBe(true);
    expect(mem.getHolderBlockCount(tagA)).toBe(0);
    expect(mem.getMetricsSnapshot().blocksFreedCount).toBe(freedCountBefore); // EXIT_RECLAIM 不加 blocksFreedCount

    // 再次执行幂等返回 0；解钉延迟块后延迟计数与反向索引清零
    expect(mem.releaseExitResourcesForHolder(tagA, 11)).toBe(0);
    mem.completeDmaIo(pinnedD, 0, 12);
    expect(mem.getBlock(pinnedD)!.freed).toBe(true);
    expect(mem.getHolderBlockCount('KERNEL:DEFERRED_RECLAIM')).toBe(0);
    expect(mem.verifyInvariants('deep')).toEqual([]);
  });

  test('test_g3_pool_abstraction_and_oracle_lifeclass_used', () => {
    // ① pool 抽象：非 G3 无私有池、G3 私有池与 infraOriginZone 查询严格对应
    const g4 = new MemoryManager(4096, makeDeps(), { groupId: 'G4' });
    expect(g4.getPrivateFreePfns('Z_FAST')).toEqual([]);
    expect(g4.getInfraOriginZone(0)).toBe(-1);
    expect(g4.getPrivateFreePfns('Z_NORMAL')).toEqual([]);

    const g3 = new MemoryManager(4096, makeDeps({ poolMode: 'G3_QUOTA' }), { groupId: 'G3', kConfig: 3 });
    const sumPriv0 = g3.getPrivateFreePfns('Z_FAST').length + g3.getPrivateFreePfns('Z_NORMAL').length + g3.getPrivateFreePfns('Z_SLOW').length;
    expect(sumPriv0).toBe(4096);
    expect(g3.getFreePoolFrames()).toBe(0);

    // G3 借栈：infraOriginZone 记录来源区、不在 privateFree 也不在 ownedPfns；释放后全部复位
    const st = g3.sysAlloc(makeReq(0, 16384, { channel: 'KERNEL_STACK', tick: 1 }));
    expect(st.ok).toBe(true);
    const stPfns = g3.getBlock(st.blockId)!.pfns;
    expect(stPfns.length).toBe(4);
    for (const pfn of stPfns) {
      const origin = g3.getInfraOriginZone(pfn);
      expect(origin).toBeGreaterThanOrEqual(0);
      const originZone = g3.zones[origin]!.cfg.id;
      expect(g3.getPrivateFreePfns(originZone)).not.toContain(pfn);
      expect(g3.getOwnedPfns(originZone)).not.toContain(pfn);
    }
    g3.kernelFreeInternal(st.blockId, 2, 'EXIT_RECLAIM');
    for (const pfn of stPfns) expect(g3.getInfraOriginZone(pfn)).toBe(-1);
    expect(g3.getPrivateFreePfns('Z_FAST').length + g3.getPrivateFreePfns('Z_NORMAL').length + g3.getPrivateFreePfns('Z_SLOW').length).toBe(4096);

    // ② G5 override：普通推断输出 UNKNOWN，override 返回 { targetZoneId:'Z_FAST', lifeClassUsed:'FAST' }
    const normalInfer = (): AllocDecision => fixedDecision('Z_NORMAL', 'UNKNOWN');
    const oracleOverride = (): AllocDecision => fixedDecision('Z_FAST', 'FAST');
    let useOverride = true;
    const g5 = new MemoryManager(4096, makeDeps({
      poolMode: 'LIFETIME_ZONES',
      getPolicySwitches: () => allSwitches(true, { enable_context_cluster: false }),
      decideAllocation: () => (useOverride ? oracleOverride() : normalInfer()),
    }), { groupId: 'G5', kConfig: 3 });

    const first = g5.sysAlloc(makeReq(1, 512, { allocSiteId: 'site-o1', tick: 1 }));
    expect(first.ok).toBe(true);
    expect(first.decision?.lifeClassUsed).toBe('FAST');
    const pfnFast = g5.getBlock(first.blockId)!.pfns[0]!;
    const pageFast = g5.getSlabPage(pfnFast)!;
    expect(pageFast.pageLifeClass).toBe('FAST'); // 新页寿命档取 decision.lifeClassUsed
    expect(pageFast.ownerZone).toBe('Z_FAST');
    expect(g5.owner[pfnFast]).toBe(0); // Z_FAST 下标 0

    // 后续 lifeClassUsed='FAST' 的请求命中该页（不同 site、关闭聚簇首键也命中同寿命档）
    const second = g5.sysAlloc(makeReq(1, 512, { allocSiteId: 'site-other', tick: 2 }));
    expect(second.ok).toBe(true);
    expect(g5.getBlock(second.blockId)!.pfns[0]).toBe(pfnFast);
    expect(g5.getSlabPage(pfnFast)!.pageLifeClass).toBe('FAST');
    expect(second.decision?.reasonCode).toBe('RC_LIFE_ZONE_PARTIAL');

    // 切回普通推断 UNKNOWN：绝不覆盖原页 pageLifeClass，且四档硬过滤不串页
    useOverride = false;
    const third = g5.sysAlloc(makeReq(1, 512, { allocSiteId: 'site-o1', tick: 3 }));
    expect(third.ok).toBe(true);
    expect(third.decision?.lifeClassUsed).toBe('UNKNOWN');
    const pfnUnknown = g5.getBlock(third.blockId)!.pfns[0]!;
    expect(pfnUnknown).not.toBe(pfnFast);
    expect(g5.getSlabPage(pfnUnknown)!.pageLifeClass).toBe('UNKNOWN');
    expect(g5.getSlabPage(pfnFast)!.pageLifeClass).toBe('FAST');

    // ③ G3 下 override 选 Z_FAST 领片只消耗本区私有池；腾空后回私有池只加 slabPagesRecycled 不加 pageRecycleCount
    const g3o = new MemoryManager(4096, makeDeps({
      poolMode: 'G3_QUOTA',
      decideAllocation: () => fixedDecision('Z_FAST', 'FAST'),
    }), { groupId: 'G3', kConfig: 3 });
    const pf0 = g3o.getPrivateFreePfns('Z_FAST').length;
    const pn0 = g3o.getPrivateFreePfns('Z_NORMAL').length;
    const po = g3o.sysAlloc(makeReq(1, 2048, { tick: 1 })); // 2048B 每页 2 槽
    expect(po.ok).toBe(true);
    expect(g3o.getPrivateFreePfns('Z_FAST').length).toBe(pf0 - 1);
    expect(g3o.getPrivateFreePfns('Z_NORMAL').length).toBe(pn0); // 其它区私有池不变
    expect(g3o.getSlabPage(g3o.getBlock(po.blockId)!.pfns[0]!)!.pageLifeClass).toBe('FAST');
    const mBeforeRecycle = g3o.getMetricsSnapshot();
    expect(g3o.sysFree(1, 1, null, po.blockId, 2)).toBe(true);
    const mAfterRecycle = g3o.getMetricsSnapshot();
    expect(g3o.getPrivateFreePfns('Z_FAST').length).toBe(pf0); // 回本区私有空闲池
    expect(g3o.getFreePoolFrames()).toBe(0);
    expect(mAfterRecycle.slabPagesRecycled - mBeforeRecycle.slabPagesRecycled).toBe(1);
    expect(mAfterRecycle.pageRecycleCount - mBeforeRecycle.pageRecycleCount).toBe(0); // G3 Slab 回私有池不加 pageRecycleCount

    // 对照 G4：Slab 整页腾空回公共 FreePool 同时加 slabPagesRecycled 与 pageRecycleCount
    const g4c = new MemoryManager(4096, makeDeps(), { groupId: 'G4' });
    const b4 = g4c.sysAlloc(makeReq(1, 2048, { tick: 1 }));
    const m4a = g4c.getMetricsSnapshot();
    expect(g4c.sysFree(1, 1, null, b4.blockId, 2)).toBe(true);
    const m4b = g4c.getMetricsSnapshot();
    expect(m4b.slabPagesRecycled - m4a.slabPagesRecycled).toBe(1);
    expect(m4b.pageRecycleCount - m4a.pageRecycleCount).toBe(1);
    expect(g4c.verifyInvariants('deep')).toEqual([]);
    expect(g3.verifyInvariants('deep')).toEqual([]);
    expect(g5.verifyInvariants('deep')).toEqual([]);
    expect(g3o.verifyInvariants('deep')).toEqual([]);
  });

  test('test_zone_presets_global_modes_and_sampling', () => {
    // K=2 与 K=5 预设精确核对
    const k2mem = new MemoryManager(64, undefined, { kConfig: 2 });
    expect(k2mem.zones.map((z) => z.cfg.id)).toEqual(['Z_FAST', 'Z_SLOW']);
    expect(k2mem.zones.map((z) => z.cfg.neutralScorePermille)).toEqual([450, 550]);
    expect(k2mem.zones[0]!.cfg.colorHex).toBe('#FF6B4A');
    expect(k2mem.zones[1]!.cfg.colorHex).toBe('#3B82F6');
    const k2out = k2mem.sysAlloc(makeReq(1, 512, { tick: 1 })); // 无 deps 默认 fallback 为 Z_SLOW
    expect(k2out.ok).toBe(true);
    expect(k2out.zoneId).toBe('Z_SLOW');

    const k5mem = new MemoryManager(64, undefined, { kConfig: 5 });
    expect(k5mem.zones.map((z) => z.cfg.id)).toEqual(['Z_UFAST', 'Z_FAST', 'Z_NORMAL', 'Z_SLOW', 'Z_USLOW']);
    expect(k5mem.zones.map((z) => z.cfg.neutralScorePermille)).toEqual([450, 450, 850, 450, 450]);
    expect(k5mem.zones.map((z) => z.cfg.colorHex)).toEqual(['#FBBF24', '#FF6B4A', '#10B981', '#3B82F6', '#6366F1']);
    const k5out = k5mem.sysAlloc(makeReq(1, 512, { tick: 1 }));
    expect(k5out.zoneId).toBe('Z_NORMAL');
    expect(k2mem.verifyInvariants('deep')).toEqual([]);
    expect(k5mem.verifyInvariants('deep')).toEqual([]);

    // G1 首次适应最小 pfn vs G2 最佳适应剩余空槽最少
    const makeTwoPartial = (mode: 'FF' | 'BF') => {
      let decideCalls = 0;
      const g = new MemoryManager(4096, makeDeps({
        poolMode: 'GLOBAL',
        decideAllocation: () => { decideCalls += 1; return fixedDecision('Z_FAST', 'FAST'); },
      }), { groupId: mode === 'BF' ? 'G2' : 'G1', globalMode: mode });
      buildSlabPagesWithLiveCounts(g, 1, 512, [4, 7], {}); // 页1 4活槽(4空)，页2 7活槽(1空)
      const pfnA = g.getSlabPages()[0]!.pfn;
      const pfnB = g.getSlabPages()[1]!.pfn;
      expect(pfnA).toBeLessThan(pfnB);
      const out = g.sysAlloc(makeReq(1, 512, { tick: 100 }));
      expect(out.ok).toBe(true);
      const chosenPfn = g.getBlock(out.blockId)!.pfns[0];
      expect(decideCalls).toBe(0); // GLOBAL 模式绝不调用外部 decideAllocation
      expect(g.getZoneSummaries()).toEqual([]);
      expect(g.owner[chosenPfn!]).toBe(-2);
      return { chosenPfn, pfnA, pfnB, g };
    };
    const g1r = makeTwoPartial('FF');
    expect(g1r.chosenPfn).toBe(g1r.pfnA); // G1 选最小 pfn 的 A
    expect(g1r.g.verifyInvariants('deep')).toEqual([]);
    const g2r = makeTwoPartial('BF');
    expect(g2r.chosenPfn).toBe(g2r.pfnB); // G2 选剩余空槽最少的 B
    expect(g2r.g.verifyInvariants('deep')).toEqual([]);

    // G6 独立选页：开关开时先同 allocSiteId 再最佳适应；开关关时直接全局最佳适应；均不调 decideAllocation
    let g6DecideCalls = 0;
    let g6ClusterOn = true;
    const g6 = new MemoryManager(4096, makeDeps({
      poolMode: 'GLOBAL',
      getPolicySwitches: () => allSwitches(true, { enable_context_cluster: g6ClusterOn, enable_compaction: true }),
      decideAllocation: () => { g6DecideCalls += 1; return fixedDecision('Z_SLOW', 'SLOW'); },
    }), { groupId: 'G6', globalMode: 'SITE' });
    // 先连续各建满两页再分别释放，使 siteX 页 7活槽(1空)、siteY 页 2活槽(6空)，页 clusterSiteId 保持建页值
    const xIds: number[] = [];
    for (let i = 0; i < 8; i += 1) xIds.push(g6.sysAlloc(makeReq(1, 512, { allocSiteId: 'siteX', tick: i + 1 })).blockId);
    const yIds: number[] = [];
    for (let i = 0; i < 8; i += 1) yIds.push(g6.sysAlloc(makeReq(1, 512, { allocSiteId: 'siteY', tick: 20 + i })).blockId);
    const siteXPage = g6.getSlabPages().find((p) => p.clusterSiteId === 'siteX')!;
    const siteYPage = g6.getSlabPages().find((p) => p.clusterSiteId === 'siteY')!;
    expect(siteXPage.pfn).not.toBe(siteYPage.pfn);
    const xOnXPage = xIds.filter((id) => g6.getBlock(id)!.pfns[0] === siteXPage.pfn);
    const yOnYPage = yIds.filter((id) => g6.getBlock(id)!.pfns[0] === siteYPage.pfn);
    expect(xOnXPage.length).toBe(8);
    expect(yOnYPage.length).toBe(8);
    expect(g6.sysFree(1, 1, null, xOnXPage[0]!, 40)).toBe(true); // siteX 页剩 1 空槽（最佳适应角度更优）
    for (let i = 0; i < 6; i += 1) expect(g6.sysFree(1, 1, null, yOnYPage[i]!, 41 + i)).toBe(true); // siteY 页剩 6 空槽

    const g6Pick = g6.sysAlloc(makeReq(1, 512, { allocSiteId: 'siteY', tick: 90 }));
    expect(g6Pick.ok).toBe(true);
    expect(g6.getBlock(g6Pick.blockId)!.pfns[0]).toBe(siteYPage.pfn); // 开关开：命中同 siteY 页而非最佳适应 siteX 页
    expect(g6Pick.decision?.reasonCode).toBe('RC_LIFE_SITE_PAGE');

    g6ClusterOn = false;
    const g6NoSite = g6.sysAlloc(makeReq(1, 512, { allocSiteId: 'siteY', tick: 91 }));
    expect(g6NoSite.ok).toBe(true);
    expect(g6.getBlock(g6NoSite.blockId)!.pfns[0]).toBe(siteXPage.pfn); // 开关关：跨站点全局最佳适应到空槽最少的 siteX 页
    expect(g6DecideCalls).toBe(0);
    expect(g6.verifyInvariants('deep')).toEqual([]);

    // 16 tick 采样精确性：SAMPLE_STRIDE=16，均值/积分公式核对
    const mSample = new MemoryManager(4096, makeDeps(), { groupId: 'G4' });
    expect(mSample.getRenderSnapshot().zoneIndex.length).toBe(4096);
    expect(mSample.getRenderSnapshot().layoutMode).toBe('ZONES');
    for (let t = 1; t <= 32; t += 1) mSample.onTick(t);
    expect(mSample.getMetricsSnapshot().avgFreePoolPermille).toBe(1000);
    expect(mSample.getMetricsSnapshot().poolEmptyTimePermille).toBe(0);
    expect(mSample.getMetricsSnapshot().meanStrandedBytes).toBe(0);
    expect(mSample.getMetricsSnapshot().durationTicks).toBe(32);
    // tick 33 分配 1 个 50B（尺寸档 64，页内空槽 63*64=4032 字节计入 strandedBytes，取整浪费 14 字节另计）
    const s50 = mSample.sysAlloc(makeReq(1, 50, { tick: 33 }));
    expect(s50.ok).toBe(true);
    for (let t = 33; t <= 48; t += 1) mSample.onTick(t);
    expect(mSample.getMetricsSnapshot().meanStrandedBytes).toBe(Math.floor(4032 / 3)); // 前两次采样为 0，第三次 4032
    expect(mSample.getMetricsSnapshot().sizeRoundingWasteBytes).toBe(64 - 50);
    expect(mSample.getFingerprintState().idleFrameSampleSum).toBe(4096 + 4096 + 4095); // 三次 16 倍数采样 freePoolFrames 之和

    // setGroupMode 不重建实例重配 GLOBAL 模式
    const reCfg = new MemoryManager(128);
    reCfg.setGroupMode({ groupId: 'G6', poolMode: 'GLOBAL', globalMode: 'SITE', switches: { enable_context_cluster: true } });
    expect(reCfg.getRenderSnapshot().layoutMode).toBe('GLOBAL_POOL');
    const rcOut = reCfg.sysAlloc(makeReq(1, 256, { tick: 1 }));
    expect(rcOut.ok).toBe(true);
    expect(rcOut.zoneId).toBe('GLOBAL');
    expect(reCfg.owner[reCfg.getBlock(rcOut.blockId)!.pfns[0]!]).toBe(-2);
    expect(reCfg.verifyInvariants('deep')).toEqual([]);
  });
});

// ---------- 压测辅助 ----------

function runMixedStress(poolMode: 'LIFETIME_ZONES' | 'GLOBAL', groupId: string, globalMode: 'FF' | 'BF' | 'SITE', iterations: number, seed: number): void {
  const rand = mulberry32(seed);
  let tick = 1;
  const switches = {
    enable_behavior_trace: true,
    enable_online_profile: true,
    enable_anchor_bind: true,
    enable_context_cluster: true,
    enable_compaction: poolMode === 'GLOBAL' ? (globalMode === 'SITE') : true,
  };
  const lifeClasses: LifeClass[] = ['FAST', 'NORMAL', 'SLOW', 'UNKNOWN'];
  const siteIds = ['site-a', 'site-b', 'site-c'];
  const sizes = [32, 64, 100, 256, 512, 1024, 1500, 2048, 3000, 4096];
  let rngCursor = 0;

  const decideAllocation = (req: KernelAllocRequest): AllocDecision => {
    rngCursor += 1;
    const life = lifeClasses[rngCursor % lifeClasses.length]!;
    const zone = req.pid % 3 === 0 ? 'Z_FAST' : req.pid % 3 === 1 ? 'Z_NORMAL' : 'Z_SLOW';
    return {
      targetZoneId: poolMode === 'GLOBAL' ? 'GLOBAL' : zone,
      lifeClassUsed: poolMode === 'GLOBAL' ? 'UNKNOWN' : life,
      reasonCode: 'RC_UNKNOWN_NORMAL',
      reasonText: '压测伪随机决策',
      zoneScores: {},
      requestPageMerge: false,
    };
  };

  const mem = new MemoryManager(4096, makeDeps({
    poolMode,
    decideAllocation: (req) => decideAllocation(req),
    getPolicySwitches: () => ({ ...switches }),
    isAnchorReclaimEnabled: () => switches.enable_anchor_bind,
  }), { groupId, globalMode, kConfig: 3 });

  const debtMap = new Map<number, number>();
  mem.setKernelDebtHooks({
    chargeKseDebt: (k, t) => debtMap.set(k, (debtMap.get(k) ?? 0) + t),
    addKernelDebtTotal: () => {},
  });

  const activePids: number[] = [1, 2, 3, 4, 5, 6];
  let nextPid = 100;
  const knownBlockIds: number[] = [];

  for (let step = 1; step <= iterations; step += 1) {
    // 定期剔除已释放历史块，保证随机操作主要命中存活块以充分驱动释放/钉页/队列状态机
    if (step % 150 === 0) {
      for (let i = knownBlockIds.length - 1; i >= 0; i -= 1) {
        const b = mem.getBlock(knownBlockIds[i]!);
        if (!b || b.freed) knownBlockIds.splice(i, 1);
      }
      if (knownBlockIds.length > 1200) knownBlockIds.splice(0, knownBlockIds.length - 1200);
    }
    tick += 1;
    const op = Math.floor(rand() * 100);
    const pickPid = () => activePids[Math.floor(rand() * activePids.length)]!;
    const pickBlock = () => knownBlockIds.length > 0 ? knownBlockIds[Math.floor(rand() * knownBlockIds.length)]! : 0;

    if (op < 40) {
      // 业务分配（私有/共享）
      const pid = pickPid();
      const size = sizes[Math.floor(rand() * sizes.length)]!;
      const out = mem.sysAlloc(makeReq(pid, size, {
        kseId: pid * 10 + (Math.floor(rand() * 3)),
        creatorUtid: rand() < 0.4 ? 1 + Math.floor(rand() * 5) : null,
        isShared: rand() < 0.18,
        allocSiteId: siteIds[Math.floor(rand() * siteIds.length)]!,
        tick,
      }), { skipKseDebtCharge: rand() < 0.2 });
      if (out.ok) knownBlockIds.push(out.blockId);
    } else if (op < 47) {
      // 内核缓冲
      const out = mem.sysAlloc(makeReq(0, 4096, { channel: 'KERNEL_BUFFER', isKernelOwned: true, tick }));
      if (out.ok) knownBlockIds.push(out.blockId);
    } else if (op < 55) {
      // 栈分配（内核/用户）
      const kernelStack = rand() < 0.6;
      const pid = pickPid();
      const out = mem.sysAlloc(makeReq(kernelStack ? 0 : pid, kernelStack ? 16384 : 8192, {
        channel: kernelStack ? 'KERNEL_STACK' : 'USER_STACK',
        kseId: 1 + Math.floor(rand() * 20),
        tick,
      }));
      if (out.ok) knownBlockIds.push(out.blockId);
    } else if (op < 68) {
      // sysFree（混合正确与错误权限调用）
      const id = pickBlock();
      const pid = rand() < 0.8 ? pickPid() : pickPid() + 500;
      const b = mem.getBlock(id);
      if (b && rand() < 0.7) {
        const tag = Array.from(b.handleHolders)[0] ?? `${pid}:${pid}`;
        const m = tag.match(/^(\d+):u(\d+)$/) ?? tag.match(/^(\d+):(\d+)$/);
        const apid = m ? Number(m[1]) : pid;
        const akse = m && !tag.includes('u') ? Number(m[2]) : apid;
        const autid = m && tag.includes('u') ? Number(m[2]) : null;
        mem.sysFree(apid, akse, autid, id, tick);
      } else {
        mem.sysFree(pid, pid, null, id, tick);
      }
    } else if (op < 75) {
      // DMA pin / completeDmaIo
      const id = pickBlock();
      if (rand() < 0.55) mem.pinBufferForDma(id, tick);
      else mem.completeDmaIo(id, 0, tick);
    } else if (op < 81) {
      // 内部释放（内核缓存/栈/退出回收）
      const id = pickBlock();
      const reasons = ['CACHE_LRU', 'ANCHOR_CLOSE', 'EXIT_RECLAIM'] as const;
      mem.kernelFreeInternal(id, tick, reasons[Math.floor(rand() * 3)]!);
    } else if (op < 88) {
      // 队列推/弹
      const q = rand() < 0.5 ? 'qs' : 'qs2';
      const id = pickBlock();
      const b = mem.getBlock(id);
      if (rand() < 0.5) {
        const tag = b && b.handleHolders.size > 0 ? Array.from(b.handleHolders)[0]! : '1:1';
        mem.pushQueue(q, tag, id, tick);
      } else {
        const rpid = pickPid();
        const tag = `${rpid}:u${rpid}`;
        mem.popQueueForReceiver(q, tag, rpid, tick);
      }
    } else if (op < 92) {
      // 合并腾空
      mem.compact(rand() < 0.7 ? 'ALL' : (poolMode === 'GLOBAL' ? 'ALL' : 'Z_NORMAL'), 1 + Math.floor(rand() * 16), 1 + Math.floor(rand() * 20), rand() < 0.5);
    } else if (op < 97) {
      // 进程退出清理，并补充新进程 pid 保持活跃进程池
      const idx = Math.floor(rand() * activePids.length);
      const pid = activePids[idx]!;
      activePids.splice(idx, 1);
      mem.releaseProcessResources(pid, tick);
      const freshPid = nextPid++;
      activePids.push(freshPid);
      const uStack = mem.sysAlloc(makeReq(freshPid, 8192, { channel: 'USER_STACK', tick }));
      if (uStack.ok) knownBlockIds.push(uStack.blockId);
    } else {
      mem.drainGlobalQueues(tick);
      mem.touchBlock(pickBlock(), tick);
    }

    mem.onTick(tick);
    expect(mem.verifyInvariants('fast')).toEqual([]);
    if (poolMode === 'GLOBAL') {
      let ownedMinus2 = 0;
      let badOwner = 0;
      for (let pfn = 0; pfn < mem.totalFrames; pfn += 1) {
        const o = mem.owner[pfn];
        if (o !== -1 && o !== -2) badOwner += 1;
        if (o === -2) ownedMinus2 += 1;
      }
      expect(badOwner).toBe(0);
      expect(mem.getFreePoolFrames() + ownedMinus2).toBe(mem.totalFrames);
      if (step % 100 === 0) expect(mem.getZoneSummaries()).toEqual([]);
    }
    if (step % 1000 === 0) {
      expect(mem.verifyInvariants('deep')).toEqual([]);
      expect(mem.getMetricsSnapshot().compactCpuTicksSpent).toBe(2 * mem.getMetricsSnapshot().movedSlots);
    }
  }
  expect(mem.verifyInvariants('deep')).toEqual([]);
  const snap = mem.getMetricsSnapshot();
  expect(snap.durationTicks).toBeGreaterThanOrEqual(iterations);
  expect(snap.phaseFlipLag1Ticks).toBe(-1);
}

function runG3Stress(iterations: number, seed: number): void {
  const rand = mulberry32(seed);
  const zones: ZoneId[] = ['Z_FAST', 'Z_NORMAL', 'Z_SLOW'];
  const mem = new MemoryManager(4096, makeDeps({
    poolMode: 'G3_QUOTA',
    decideAllocation: (req: KernelAllocRequest) => {
      const z = zones[(req.pid + Math.floor(req.sizeBytes)) % 3]!;
      return fixedDecision(z, 'UNKNOWN');
    },
  }), { groupId: 'G3', kConfig: 3 });
  const initialOwner = Array.from(mem.owner);
  const initialQuotas = zones.map((z) => mem.getPrivateFreePfns(z).length);

  const activePids = [1, 2, 3, 4, 5, 6, 7, 8];
  let nextPid = 200;
  const knownIds: number[] = [];
  let tick = 0;

  for (let step = 1; step <= iterations; step += 1) {
    tick += 1;
    const op = Math.floor(rand() * 100);
    const pickId = () => knownIds.length > 0 ? knownIds[Math.floor(rand() * knownIds.length)]! : 0;
    const pickPid = () => activePids[Math.floor(rand() * activePids.length)]!;

    if (op < 48) {
      const size = [64, 256, 512, 1024, 2048, 4096][Math.floor(rand() * 6)]!;
      const out = mem.sysAlloc(makeReq(pickPid(), size, { isShared: rand() < 0.15, allocSiteId: rand() < 0.5 ? 's1' : 's2', tick }));
      if (out.ok) knownIds.push(out.blockId);
    } else if (op < 62) {
      // 跨区内核栈/用户栈借用
      const isKernel = rand() < 0.7;
      const out = mem.sysAlloc(makeReq(isKernel ? 0 : pickPid(), isKernel ? 16384 : 8192, {
        channel: isKernel ? 'KERNEL_STACK' : 'USER_STACK', kseId: 1 + Math.floor(rand() * 30), tick,
      }));
      if (out.ok) knownIds.push(out.blockId);
    } else if (op < 78) {
      const id = pickId();
      const b = mem.getBlock(id);
      if (b && rand() < 0.7) {
        const tag = Array.from(b.handleHolders)[0] ?? '';
        const m = tag.match(/^(\d+):u(\d+)$/) ?? tag.match(/^(\d+):(\d+)$/);
        if (m) mem.sysFree(Number(m[1]), m[2] ? Number(m[2]) : Number(m[1]), tag.includes('u') ? Number(m[2]) : null, id, tick);
      } else {
        mem.kernelFreeInternal(id, tick, 'EXIT_RECLAIM');
      }
    } else if (op < 85) {
      if (rand() < 0.5) mem.pinBufferForDma(pickId(), tick);
      else mem.completeDmaIo(pickId(), 0, tick);
    } else if (op < 92) {
      mem.compact(zones[Math.floor(rand() * 3)]!, 4, 1, true);
    } else if (op < 97) {
      const idx = Math.floor(rand() * activePids.length);
      const pid = activePids[idx]!;
      activePids.splice(idx, 1);
      mem.releaseProcessResources(pid, tick);
      activePids.push(nextPid++);
    } else {
      mem.drainGlobalQueues(tick);
    }

    expect(mem.getFreePoolFrames()).toBe(0);
    expect(mem.verifyInvariants('fast')).toEqual([]);
    if (step % 500 === 0) {
      expect(Array.from(mem.owner)).toEqual(initialOwner); // G3 owner 数组全生命周期恒定
      expect(zones.map((z) => mem.getPrivateFreePfns(z).length).reduce((a, b) => a + b, 0) <= 4096).toBe(true);
      expect(mem.getByteConservationBreakdown().sumBytes).toBe(16_777_216);
      expect(mem.verifyInvariants('deep')).toEqual([]);
      // 每个区配额在 栈借用占用 之外保持：privateFree + owned + infra == quota（由 invariants 复核）
      const sumCounts = mem.getZoneSummaries().reduce((acc, s) => acc + s.ownedCount + (s.privateFreeCount ?? 0) + (s.infrastructureInUseCount ?? 0), 0);
      expect(sumCounts).toBe(4096);
      expect(initialQuotas.reduce((a, b) => a + b, 0)).toBe(4096);
    }
  }
  // 释放全部可释放并收尾，核对最终账本仍严格成立
  expect(Array.from(mem.owner)).toEqual(initialOwner);
  expect(mem.verifyInvariants('deep')).toEqual([]);
}

function fullTeardownCheck(isG3: boolean): void {
  const mem = new MemoryManager(4096, makeDeps({
    poolMode: isG3 ? 'G3_QUOTA' : 'LIFETIME_ZONES',
    decideAllocation: (req) => fixedDecision(req.pid % 2 === 0 ? 'Z_FAST' : 'Z_NORMAL', 'UNKNOWN'),
  }), { groupId: isG3 ? 'G3' : 'G4', kConfig: 3 });
  const initialPrivate = (z: string) => mem.getPrivateFreePfns(z).length;

  for (const pid of [1, 2, 3]) {
    for (let i = 0; i < 12; i += 1) {
      mem.sysAlloc(makeReq(pid, [128, 512, 2048, 3000][i % 4]!, { isShared: i % 5 === 0, creatorUtid: i % 2 === 0 ? i : null, kseId: 10 + pid, tick: i }));
    }
    mem.sysAlloc(makeReq(pid, 8192, { channel: 'USER_STACK', tick: 20 }));
    mem.sysAlloc(makeReq(pid, 16384, { channel: 'KERNEL_STACK', kseId: pid + 100, tick: 21 }));
  }
  // 队列驻留共享与非共享块、内核缓存缓冲
  for (const b of mem.getAliveBlocks()) {
    if (b.channel === 'BUSINESS' && !b.isShared && b.ownerPidForMapping === 2 && mem.getHolderBlockCount(Array.from(b.handleHolders)[0]!) > 0) {
      const tag = Array.from(b.handleHolders)[0]!;
      mem.pushQueue('resq', tag, b.blockId, 30);
      break;
    }
  }
  const kb = mem.sysAlloc(makeReq(0, 4096, { channel: 'KERNEL_BUFFER', isKernelOwned: true, tick: 31 }));
  expect(kb.ok).toBe(true);
  expect(mem.verifyInvariants('deep')).toEqual([]);

  const freedBeforeExit = mem.getMetricsSnapshot().blocksFreedCount;
  for (const pid of [1, 2, 3]) mem.releaseProcessResources(pid, 40);
  // 内核锚点缓冲由内核自己统一释放（进程退出绝不清 KERNEL: 桶）
  for (const b of mem.getAliveBlocks()) {
    if (b.channel === 'KERNEL_BUFFER' || b.isKernelStack) mem.kernelFreeInternal(b.blockId, 41, 'ANCHOR_CLOSE');
  }
  mem.drainGlobalQueues(42);

  expect(mem.getMetricsSnapshot().blocksFreedCount).toBe(freedBeforeExit); // EXIT_RECLAIM 不计 blocksFreedCount
  expect(mem.getFreePoolFrames()).toBe(isG3 ? 0 : 4096);
  expect(mem.kernelPageTable.size).toBe(0);
  expect(mem.kernelSharedPageTable.size).toBe(0);
  expect(mem.kernelPfnToVpn.size).toBe(0);
  expect(mem.shmPfnToVpn.size).toBe(0);
  expect(mem.getSlabPages()).toEqual([]);
  expect(mem.getDeferredBlockCount()).toBe(0);
  expect(mem.getAliveBlocks()).toEqual([]);
  for (const key of Array.from(mem.holderBlocks.keys())) expect(mem.getHolderBlockCount(key)).toBe(0);
  for (const b of mem.getAllBlocks()) {
    expect(b.pendingExitReclaim).toBe(false);
    expect(b.handleHolders.size).toBe(0);
  }
  for (const z of ['Z_FAST', 'Z_NORMAL', 'Z_SLOW']) {
    expect(mem.getOwnedPfns(z)).toEqual([]);
    if (isG3) {
      expect(mem.getPrivateFreePfns(z).length).toBe(initialPrivate(z));
    }
    const handlePages = [1, 2, 3].map((pid) => mem.getProcessPageTable(pid));
    for (const h of handlePages) {
      expect(h.pageTable.size).toBe(0);
      expect(h.pfnToVpn.size).toBe(0);
      expect(h.deferredMappingCount).toBe(0);
    }
  }
  if (isG3) {
    expect(mem.getPrivateFreePfns('Z_FAST').length).toBe(1365);
    expect(mem.getPrivateFreePfns('Z_NORMAL').length).toBe(1366);
    expect(mem.getPrivateFreePfns('Z_SLOW').length).toBe(1365);
  }
  expect(mem.verifyInvariants('deep')).toEqual([]);
}
