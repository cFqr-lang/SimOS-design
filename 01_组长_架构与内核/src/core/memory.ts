/**
 * SimOS 内存管理器的可运行基线。
 *
 * 该实现保留设计方案中最重要的底层不变量：
 * - 物理页总数固定，空闲页由 Set 按最小 PFN 分配。
 * - 小对象使用同尺寸 Slab 页，大对象和栈使用独占页组。
 * - 释放前检查 DMA 钉住计数，避免页表和物理页提前复用。
 * - 页面完全为空时先删除页表映射，再归还物理页。
 *
 * 复杂的寿命区整理由成员模块在同一接口上扩展。组长版本先提供可验证、
 * 无 DOM 依赖的底座，保证桌面和无头跑批使用同一套内存语义。
 */
import type {
  AllocOutcome, BlockRecord, CompactReport, FreeReason, IMemoryManager, KernelAllocRequest,
  MemoryRenderSnapshot, MetricsSnapshot, PageTableEntry, ProcessPageTableHandle, SlabPageInfo,
  ZoneId,
} from './types';

const SLOT_SIZES = [64, 128, 256, 512, 1024, 2048];
const PAGE_BYTES = 4096;

function slotSizeFor(sizeBytes: number): number {
  // 业务小对象只能落入六个固定尺寸档，避免运行期产生不可复现的槽位大小。
  const size = Math.max(1, Math.floor(sizeBytes));
  return SLOT_SIZES.find((candidate) => candidate >= size) ?? 0;
}

function slotsFor(slotSize: number): number {
  // 每个 Slab 页固定 4096 字节，槽数由尺寸档直接计算。
  return slotSize > 0 ? Math.floor(PAGE_BYTES / slotSize) : 1;
}

function smallest(set: Set<number>): number | undefined {
  // 逐项扫描取得最小 PFN，保证分配顺序不依赖 Set 的插入历史。
  let result: number | undefined;
  for (const value of set) {
    if (result === undefined || value < result) result = value;
  }
  return result;
}

export class MemoryManager implements IMemoryManager {
  private readonly totalFrames: number;
  private readonly freeFrames = new Set<number>();
  private readonly blocks = new Map<number, BlockRecord>();
  private readonly pages = new Map<number, SlabPageInfo>();
  private readonly pageTables = new Map<number, ProcessPageTableHandle>();
  private nextBlockId = 1;
  private readonly metrics: MetricsSnapshot = {
    tick: 0, allocCount: 0, freeCount: 0, initialStarveCount: 0,
    oomRejectCount: 0, blocksFreedCount: 0, slabPagesRecycled: 0,
    pageRecycleCount: 0, compactCpuTicksSpent: 0, strandedByteTicks: 0, busyFreeCount: 0,
  };

  constructor(totalFrames = 4096) {
    // 物理页数量是底座不变量的一部分，构造时立即拒绝非法配置。
    if (!Number.isInteger(totalFrames) || totalFrames <= 0) throw new RangeError('totalFrames 必须为正整数');
    this.totalFrames = totalFrames;
    // 初始状态所有物理页都在公共空闲池中。
    for (let pfn = 0; pfn < totalFrames; pfn += 1) this.freeFrames.add(pfn);
  }

  getProcessPageTable(pid: number): ProcessPageTableHandle {
    // 每个 PID 只拥有一个页表句柄，延迟 DMA 回收期间也复用该对象。
    const existing = this.pageTables.get(pid);
    if (existing) return existing;
    const handle: ProcessPageTableHandle = {
      pageTable: new Map(), pfnToVpn: new Map(), vpnBitmap: new Uint32Array(1024),
      deferredMappingCount: 0, isZombie: false, isDestroyed: false,
    };
    this.pageTables.set(pid, handle);
    return handle;
  }

  sysAlloc(req: KernelAllocRequest): AllocOutcome {
    // 所有分配都先记录当前 tick，保证指标与事件时间一致。
    this.metrics.tick = req.tick;
    if (!Number.isInteger(req.sizeBytes) || req.sizeBytes <= 0) {
      return { ok: false, blockId: -1, zoneId: null, decision: null };
    }

    // 2048 字节及以下走多槽 Slab，其余请求按独占页组处理。
    const isSlab = req.sizeBytes <= 2048 && slotSizeFor(req.sizeBytes) > 0;
    const slotSize = isSlab ? slotSizeFor(req.sizeBytes) : 0;
    const pagesNeeded = isSlab ? 1 : Math.ceil(req.sizeBytes / PAGE_BYTES);
    // 不足时只报告失败，不部分占用页，确保操作具有原子性。
    if (this.freeFrames.size < pagesNeeded) {
      this.metrics.initialStarveCount += 1;
      return { ok: false, blockId: -1, zoneId: null, decision: null };
    }

    const blockId = this.nextBlockId++;
    // pageKind 和 mappingScope 同时决定候选页纯度和页表归属。
    const pageKind = req.isKernelOwned ? 'KERNEL' : req.isShared ? 'USER_SHARED' : 'USER_PRIVATE';
    const mappingScope = req.isKernelOwned ? 'KERNEL' : req.isShared ? 'KERNEL_SHARED' : 'PROCESS';
    const zoneId: ZoneId = req.isKernelStack ? 'Z_SLOW' : req.isKernelOwned ? 'Z_NORMAL' : 'Z_FAST';

    const pfn = isSlab ? this.findCompatiblePage(req.pid, slotSize, pageKind) : undefined;
    let targetPfn = pfn;
    let slotIndex = 0;
    let vpnBase = 0;
    let allocatedPfns: number[] = [];

    if (isSlab && targetPfn !== undefined) {
      // 命中兼容 Slab 页时只填一个空槽，物理页不会重复领取。
      const page = this.pages.get(targetPfn);
      if (!page) throw new Error('Slab 页索引损坏');
      slotIndex = page.slotBlocks.findIndex((value) => value === 0);
      page.slotBlocks[slotIndex] = blockId;
      page.liveSlots += 1;
      page.lastTouchTick = req.tick;
      vpnBase = this.getOrCreateVpn(req.pid, targetPfn, mappingScope, zoneId);
    } else {
      // 没有兼容页时从公共池按最小 PFN 领取新页组。
      const firstPfn = smallest(this.freeFrames);
      if (firstPfn === undefined) {
        this.metrics.initialStarveCount += 1;
        return { ok: false, blockId: -1, zoneId: null, decision: null };
      }
      targetPfn = firstPfn;
      const pfns: number[] = [];
      // 先收集完整页组，再创建 BlockRecord，避免中途失败留下半个块。
      for (let index = 0; index < pagesNeeded; index += 1) {
        const next = smallest(this.freeFrames);
        if (next === undefined) throw new Error('FreePool 在分配过程中耗尽');
        this.freeFrames.delete(next);
        pfns.push(next);
      }
      allocatedPfns = pfns;
      if (isSlab) {
        // 新 Slab 页只记录首个块，后续块复用同一槽位数组。
        const page: SlabPageInfo = {
          pfn: firstPfn, ownerZone: zoneId, ownerPid: req.isShared ? -1 : req.pid,
          isSharedPage: req.isShared, pageKind, mappingScope, slotSize,
          totalSlots: slotsFor(slotSize), liveSlots: 1, pinnedSlotCount: 0,
          slotBlocks: new Int32Array(slotsFor(slotSize)), clusterSiteId: req.allocSiteId,
          pageLifeClass: 'UNKNOWN', lastTouchTick: req.tick,
        };
        page.slotBlocks[0] = blockId;
        this.pages.set(firstPfn, page);
        slotIndex = 0;
        vpnBase = this.getOrCreateVpn(req.pid, firstPfn, mappingScope, zoneId);
      } else {
        // 独占大对象的每个 PFN 都建立一个标准 vpn -> pfn 映射。
        vpnBase = this.getOrCreateVpn(req.pid, firstPfn, mappingScope, zoneId);
        for (const pfn of allocatedPfns.slice(1)) {
          this.getOrCreateVpn(req.pid, pfn, mappingScope, zoneId);
        }
      }
    }

    const block: BlockRecord = {
      blockId, ownerPidForMapping: req.pid, creatorUtid: req.creatorUtid,
      sizeBytes: req.sizeBytes, slotSize, mappingScope, pageKind, zoneId,
      pfns: isSlab ? [targetPfn as number] : allocatedPfns,
      vpnBase, vpnCount: pagesNeeded, vaddr: vpnBase * PAGE_BYTES + slotIndex * slotSize,
      slotIndex, freed: false, allocTick: req.tick, freeTick: null, dmaPinCount: 0,
      pendingExitReclaim: false, handleHolders: new Set([this.ownerTag(req)]),
      isKernelOwned: req.isKernelOwned, isKernelStack: req.isKernelStack,
      channel: req.channel, allocSiteId: req.allocSiteId,
    };
    this.blocks.set(blockId, block);
    this.metrics.allocCount += 1;
    this.metrics.tick = req.tick;
    return {
      ok: true, blockId, zoneId,
      decision: { targetZoneId: zoneId, lifeClassUsed: 'UNKNOWN', reasonCode: 'BASELINE', reasonText: '组长底座确定性分配', zoneScores: {}, requestPageMerge: false },
    };
  }

  sysFree(blockId: number, actorTag: string, tick: number): boolean {
    // 外部释放要求块仍存活且调用者持有唯一句柄。
    const block = this.blocks.get(blockId);
    if (!block || block.freed || !block.handleHolders.has(actorTag)) return false;
    // DMA 期间拒绝释放，防止 IRQ1 访问已经复用的物理页。
    if (block.dmaPinCount > 0) {
      this.metrics.busyFreeCount += 1;
      return false;
    }
    return this.release(block, tick, 'SYS_FREE');
  }

  kernelFreeInternal(blockId: number, tick: number, reason: FreeReason): boolean {
    // 内部释放允许幂等调用，但仍必须遵守 DMA 延迟回收规则。
    const block = this.blocks.get(blockId);
    if (!block || block.freed) return true;
    if (block.dmaPinCount > 0) {
      // 延迟标签替换用户持有者，IRQ1 完成后再执行真正释放。
      block.pendingExitReclaim = true;
      block.handleHolders = new Set(['KERNEL:DEFERRED_RECLAIM']);
      return false;
    }
    return this.release(block, tick, reason);
  }

  pinBlock(blockId: number): boolean {
    // pin 计数按块递增，页级 pinnedSlotCount 只在 0 -> 1 时递增。
    const block = this.blocks.get(blockId);
    if (!block || block.freed) return false;
    block.dmaPinCount += 1;
    const pfn = block.pfns[0];
    if (pfn === undefined) return false;
    const page = this.pages.get(pfn);
    if (page && block.dmaPinCount === 1) page.pinnedSlotCount += 1;
    return true;
  }

  unpinBlock(blockId: number, tick: number): void {
    // 解钉计数按块递减，最后一次解钉才允许延迟回收或整理。
    const block = this.blocks.get(blockId);
    if (!block || block.dmaPinCount <= 0) return;
    block.dmaPinCount -= 1;
    const pfn = block.pfns[0];
    const page = pfn === undefined ? undefined : this.pages.get(pfn);
    if (page && block.dmaPinCount === 0) page.pinnedSlotCount = Math.max(0, page.pinnedSlotCount - 1);
    if (block.dmaPinCount === 0 && block.pendingExitReclaim) this.release(block, tick, 'EXIT_RECLAIM');
  }

  getBlock(blockId: number): BlockRecord | undefined {
    return this.blocks.get(blockId);
  }

  getMetrics(): MetricsSnapshot {
    return { ...this.metrics };
  }

  getRenderSnapshot(tick: number): MemoryRenderSnapshot {
    // UI 快照使用新 TypedArray，避免渲染层修改内存管理器内部数组。
    const owner = new Int16Array(this.totalFrames);
    owner.fill(-1);
    const zoneIndex = new Uint8Array(this.totalFrames);
    for (const page of this.pages.values()) {
      const ownerValue = page.ownerZone === 'Z_FAST' ? 0 : page.ownerZone === 'Z_NORMAL' ? 1 : 2;
      owner[page.pfn] = ownerValue;
      zoneIndex[page.pfn] = ownerValue < 0 ? 254 : ownerValue;
    }
    return { tick, owner, zoneIndex, freePoolFrames: this.freeFrames.size, metrics: this.getMetrics() };
  }

  compact(tick: number): CompactReport {
    // 只整理未钉住的用户私有进程页，内核页和共享页保持不动。
    let movedSlots = 0;
    let reclaimedPages = 0;
    const sources = Array.from(this.pages.values())
      .filter((page) => page.pageKind === 'USER_PRIVATE' && page.mappingScope === 'PROCESS' && page.pinnedSlotCount === 0 && page.liveSlots * 2 <= page.totalSlots)
      .sort((left, right) => left.liveSlots - right.liveSlots || left.pfn - right.pfn);

    for (const source of sources) {
      // 每次整理从最少存活槽的源页开始，优先获得完整回收收益。
      if (!this.pages.has(source.pfn) || source.liveSlots === 0) continue;
      // 目标页必须同进程、同尺寸、同页类型并拥有足够空槽。
      const target = Array.from(this.pages.values())
        .filter((page) => page.pfn !== source.pfn && page.pageKind === source.pageKind && page.mappingScope === source.mappingScope && page.ownerPid === source.ownerPid && page.slotSize === source.slotSize && page.pinnedSlotCount === 0 && page.liveSlots < page.totalSlots)
        .sort((left, right) => (right.totalSlots - right.liveSlots) - (left.totalSlots - left.liveSlots) || left.pfn - right.pfn)[0];
      if (!target || target.totalSlots - target.liveSlots < source.liveSlots) continue;

      const sourceTable = this.pageTables.get(source.ownerPid);
      const sourceVpn = sourceTable?.pfnToVpn.get(source.pfn);
      const targetVpn = sourceTable?.pfnToVpn.get(target.pfn);
      if (!sourceTable || sourceVpn === undefined || targetVpn === undefined) continue;
      const sourceEntry = sourceTable.pageTable.get(sourceVpn);
      const targetEntry = sourceTable.pageTable.get(targetVpn);
      if (!sourceEntry || !targetEntry) continue;

      // 槽位按数组顺序搬移，保证同一输入在不同机器上有相同结果。
      for (let index = 0; index < source.slotBlocks.length; index += 1) {
        const blockId = source.slotBlocks[index];
        if (blockId === 0 || blockId === undefined) continue;
        const targetSlot = target.slotBlocks.findIndex((value) => value === 0);
        const block = this.blocks.get(blockId);
        if (targetSlot < 0 || !block) continue;
        source.slotBlocks[index] = 0;
        target.slotBlocks[targetSlot] = blockId;
        block.pfns = [target.pfn];
        block.slotIndex = targetSlot;
        block.vaddr = targetVpn * PAGE_BYTES + targetSlot * block.slotSize;
        target.liveSlots += 1;
        source.liveSlots -= 1;
        sourceEntry.refCount -= 1;
        targetEntry.refCount += 1;
        movedSlots += 1;
      }
      source.lastTouchTick = tick;
      target.lastTouchTick = tick;
      if (source.liveSlots === 0) {
        // 源页完全腾空后先删正向和反向页表，再把 PFN 放回 FreePool。
        this.pages.delete(source.pfn);
        sourceTable.pageTable.delete(sourceVpn);
        sourceTable.pfnToVpn.delete(source.pfn);
        this.freeFrames.add(source.pfn);
        reclaimedPages += 1;
        this.metrics.slabPagesRecycled += 1;
        this.metrics.pageRecycleCount += 1;
      }
    }

    const cpuTicksSpent = movedSlots * 2;
    this.metrics.compactCpuTicksSpent += cpuTicksSpent;
    this.metrics.tick = tick;
    return { movedSlots, reclaimedPages, cpuTicksSpent };
  }

  verifyInvariants(): string[] {
    // deep 校验只读当前账本，不执行修复，错误必须由调用方显式处理。
    const errors: string[] = [];
    // 使用存活块 PFN 的去重集合核对物理页守恒。
    const usedFrames = new Set<number>();
    for (const block of this.blocks.values()) {
      if (!block.freed) for (const pfn of block.pfns) usedFrames.add(pfn);
    }
    if (this.freeFrames.size + usedFrames.size !== this.totalFrames) errors.push('FreePool 与存活块物理页数量不守恒');
    for (const page of this.pages.values()) {
      if (page.liveSlots <= 0) errors.push('Slab 页存在非正 liveSlots');
      const occupied = Array.from(page.slotBlocks).filter((value) => value !== 0).length;
      if (occupied !== page.liveSlots) errors.push('Slab 页 liveSlots 与槽位账本不一致');
    }
    for (const block of this.blocks.values()) {
      if (!block.freed && block.handleHolders.size !== 1) errors.push('存活块必须恰好有一个句柄持有者');
    }
    return errors;
  }

  private findCompatiblePage(pid: number, slotSize: number, pageKind: string): number | undefined {
    // 兼容页选择按 PFN 最小值裁决，避免依赖 Map 遍历顺序。
    let candidate: number | undefined;
    for (const page of this.pages.values()) {
      if (page.slotSize !== slotSize || page.pageKind !== pageKind || page.liveSlots >= page.totalSlots) continue;
      if (pageKind === 'USER_PRIVATE' && page.ownerPid !== pid) continue;
      if (candidate === undefined || page.pfn < candidate) candidate = page.pfn;
    }
    return candidate;
  }

  private getOrCreateVpn(pid: number, pfn: number, mappingScope: string, zoneId: ZoneId): number {
    // 同一物理页在同一进程只建立一个 vpn，槽位通过页内偏移区分。
    const handle = this.getProcessPageTable(pid);
    const existing = handle.pfnToVpn.get(pfn);
    if (existing !== undefined) {
      // 新增槽位共享旧映射，只增加 PTE 引用计数。
      const entry = handle.pageTable.get(existing);
      if (entry) entry.refCount += 1;
      return existing;
    }
    const vpn = handle.pageTable.size + 1;
    const entry: PageTableEntry = { vpn, pfn, refCount: 1, zoneTag: zoneId };
    handle.pageTable.set(vpn, entry);
    handle.pfnToVpn.set(pfn, vpn);
    return vpn;
  }

  private ownerTag(req: KernelAllocRequest): string {
    // KSE 和 UCB 使用不同标签格式，队列和内核延迟标签不会混淆。
    return req.creatorUtid === null ? String(req.pid) + ':' + String(req.kseId) : String(req.pid) + ':u' + String(req.creatorUtid);
  }

  private release(block: BlockRecord, tick: number, reason: FreeReason): boolean {
    // 该函数是唯一真正清槽和归还物理页的底层入口。
    if (block.freed) return true;
    const pfn = block.pfns[0];
    const page = pfn === undefined ? undefined : this.pages.get(pfn);
    if (page) {
      // Slab 释放只清空当前槽，页内仍有对象时不得删除页映射。
      const table = this.pageTables.get(block.ownerPidForMapping);
      const vpn = table?.pfnToVpn.get(page.pfn);
      const entry = vpn === undefined ? undefined : table?.pageTable.get(vpn);
      if (entry) entry.refCount = Math.max(0, entry.refCount - 1);
      page.slotBlocks[block.slotIndex] = 0;
      page.liveSlots -= 1;
      if (page.liveSlots === 0) {
        // 最后一个槽释放后，先解绑 PTE，再归还物理页。
        this.pages.delete(page.pfn);
        const table = this.pageTables.get(block.ownerPidForMapping);
        const vpn = table?.pfnToVpn.get(page.pfn);
        if (table && vpn !== undefined) {
          table.pfnToVpn.delete(page.pfn);
          table.pageTable.delete(vpn);
        }
        this.freeFrames.add(page.pfn);
        this.metrics.slabPagesRecycled += 1;
        this.metrics.pageRecycleCount += 1;
      }
    } else {
      // 独占页组释放时逐页解绑并全部归还 FreePool。
      const table = this.pageTables.get(block.ownerPidForMapping);
      for (const pfn of block.pfns) {
        const vpn = table?.pfnToVpn.get(pfn);
        if (table && vpn !== undefined) {
          table.pfnToVpn.delete(pfn);
          table.pageTable.delete(vpn);
        }
        this.freeFrames.add(pfn);
      }
    }
    block.freed = true;
    block.freeTick = tick;
    block.handleHolders.clear();
    this.metrics.freeCount += 1;
    if (reason === 'SYS_FREE' || reason === 'TIMER_FREE') this.metrics.blocksFreedCount += 1;
    return true;
  }
}
