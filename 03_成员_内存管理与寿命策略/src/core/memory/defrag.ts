/**
 * 非共享半满页两阶段合并腾空（设计 §6.4 第 2 步）。
 * 先规划确认目标空槽足够再整页原子搬移，严格同步 PTE.refCount、块 vaddr/vpnBase 与源页解绑回收。
 */
// 类型与页表/槽位工具导入：合并腾空只操作私有进程页表与块句柄字段，不依赖具体池实现细节。
import type { BlockRecord, SlabPageInfo, ZoneId } from '../../../../01_组长_架构与内核/src/core/types';
import { allocateVpnSegment, setPageMapping, type MappingTable } from './pagetable';
import { findFirstFreeSlot } from './slab';
import { PAGE_SIZE } from './zone';

// 单轮最多搬移 64 个槽位的预算上限：与最多腾空 16 页同时生效，防止单次整理长时间独占 CPU。
export const MAX_MOVED_SLOTS_PER_PASS = 64;

// 通过上下文回调注入所需外部能力，使本文件保持纯算法模块、可直接单测，不反向耦合 MemoryManager 私有字段。
export interface CompactionContext {
  // 全部存活非空 Slab 页主表（按 pfn 索引）。
  slabPages: Map<number, SlabPageInfo>;
  // 按进程 PID 获取其私有页表统一视图，槽位搬移只在该页表内改映射引用。
  getPrivateTable: (pid: number) => MappingTable;
  // 按 blockId 查块句柄记录，搬移后原地更新其物理位置与虚拟地址字段。
  getBlock: (blockId: number) => BlockRecord | undefined;
  // 槽数变化后同步未满站点页索引回调。
  syncPartialIndex: (page: SlabPageInfo) => void;
  // 源页 liveSlots 归 0 后交由上层统一执行解绑 PTE、清索引与按 poolMode 还池。
  recycleEmptyPage: (page: SlabPageInfo) => void;
  // 当前逻辑时钟，用于刷新被搬页与块的最后触碰时间。
  tick: number;
}

export interface CompactionOptions {
  // 限定源页所在寿命区；'ALL' 表示不限区（配合全局分支或全表整理使用）。
  targetZone: ZoneId | 'ALL';
  // 本次最多腾空的物理页数预算（上层通常传 16）。
  maxReclaimPages: number;
  // 是否走 G6 全局分支：true 时忽略寿命区与寿命档边界，只按进程、尺寸档与站点归并。
  isGlobalBranch: boolean;
  // 是否启用聚簇倾向（透传保留契约，G6 目标排序第一键固定同站点优先）。
  enableCluster: boolean;
  // 可选自定义槽位搬移预算；不传时使用 MAX_MOVED_SLOTS_PER_PASS。
  maxMovedSlotsPerPass?: number;
}

// 整理结果只汇报真实搬移槽数与实际腾空页数，CPU 成本由上层按 2*movedSlots 统一折算。
export interface CompactionResult {
  movedSlots: number;
  reclaimedPages: number;
}

// 目标页优先级比较：a 优于 b 返回 true，供排序比较器统一复用避免两处规则分叉。
function isBetterTarget(a: SlabPageInfo, b: SlabPageInfo, sourceSite: string, isGlobalBranch: boolean): boolean {
  // G6 全局分支目标排序第一键恒为同 clusterSiteId 优先（§6.4 目标排序规则）
  if (isGlobalBranch) {
    // 同站点目标页编码 1、异站点编码 0，编码大者优先，尽量保持代码局部性聚合。
    const sa = a.clusterSiteId === sourceSite ? 1 : 0;
    const sb = b.clusterSiteId === sourceSite ? 1 : 0;
    if (sa !== sb) return sa > sb;
  }
  // 剩余空槽最少的目标页优先接收，尽快填满目标页、减少整理后残留半满页数量。
  const freeA = a.totalSlots - a.liveSlots;
  const freeB = b.totalSlots - b.liveSlots;
  if (freeA !== freeB) return freeA < freeB;
  // 最小 pfn 做确定性平局裁决，杜绝 Set/Map 迭代顺序差异引起跨平台结果漂移。
  return a.pfn < b.pfn;
}

export function executeTwoPhaseCompaction(ctx: CompactionContext, opts: CompactionOptions): CompactionResult {
  // 页预算若非正数回退默认 16；槽预算优先用调用方给定值，否则取常量 64。
  const pageBudget = opts.maxReclaimPages > 0 ? Math.floor(opts.maxReclaimPages) : 16;
  const slotBudget = opts.maxMovedSlotsPerPass ?? MAX_MOVED_SLOTS_PER_PASS;
  const { slabPages } = ctx;

  // 源页：严格看 pageKind === 'USER_PRIVATE'（绝不读 mappingScope），未钉住且占用率 ≤50%
  const sources: SlabPageInfo[] = [];
  // 预先按 (ownerPid, slotSize) 分桶所有非空未满未钉住私有页，避免逐源页全表扫描
  const targetBuckets = new Map<string, SlabPageInfo[]>();
  for (const page of slabPages.values()) {
    // 只处理私有业务页：共享页跨进程页表无法安全搬移，内核页与栈页不属 Slab 业务私有页范畴。
    if (page.pageKind !== 'USER_PRIVATE') continue;
    // 作为潜在目标页的资格：1 <= liveSlots < totalSlots 且没有任何 DMA 钉住槽（pinnedSlotCount === 0）。
    if (page.liveSlots >= 1 && page.liveSlots < page.totalSlots && page.pinnedSlotCount === 0) {
      // 分桶键同时含 ownerPid 与 slotSize，天然保证后续目标页必满足同进程纯度与同槽宽。
      const key = `${page.ownerPid}:${page.slotSize}`;
      const bucket = targetBuckets.get(key);
      if (bucket) bucket.push(page);
      else targetBuckets.set(key, [page]);
    }
    // 以下筛选源页资格：含钉住槽页跳过（DMA 硬件仍按原物理地址读写，禁止搬动）。
    if (page.pinnedSlotCount !== 0) continue;
    // 占用率 <=50%（liveSlots*2 <= totalSlots）才值得腾空，按槽比例而非固定槽数阈值可覆盖所有尺寸档。
    if (page.liveSlots < 1 || page.liveSlots * 2 > page.totalSlots) continue;
    // 非全局分支且指定了具体区时只整理本区源页，避免越区触动其它寿命区页面。
    if (!opts.isGlobalBranch && opts.targetZone !== 'ALL' && page.ownerZone !== opts.targetZone) continue;
    sources.push(page);
  }
  // 残留槽数最少的源页排最前（腾空成本最小、收益最快），平局按最小 pfn 保证确定性顺序。
  sources.sort((a, b) => (a.liveSlots - b.liveSlots) || (a.pfn - b.pfn));

  // processedSourcePfns 记录已当过源页的片，防止刚搬入其它源页的旧目标再被当源二次倒腾。
  const processedSourcePfns = new Set<number>();
  // usedTargetPfns 记录本轮接收过槽位的目标页，本轮不再把它当源腾空，消除来回搬移抖动与重复扣 CPU。
  const usedTargetPfns = new Set<number>();
  let movedSlots = 0;
  let reclaimedPages = 0;

  for (const source of sources) {
    // 页预算或槽预算任一耗尽即停止本轮整理，严控单次整理最坏耗时。
    if (reclaimedPages >= pageBudget) break;
    if (movedSlots >= slotBudget) break;
    // 若本页在本轮早些时候曾作为别的源页的目标页接收过槽位，则不再当源页二次搬动
    if (usedTargetPfns.has(source.pfn) || processedSourcePfns.has(source.pfn)) continue;
    // 从主表重新取实时页对象并复核条件（静态快照遍历期间页状态可能已变化）。
    const liveSource = slabPages.get(source.pfn);
    if (!liveSource || liveSource.liveSlots <= 0 || liveSource.liveSlots * 2 > liveSource.totalSlots || liveSource.pinnedSlotCount > 0) {
      processedSourcePfns.add(source.pfn);
      continue;
    }
    processedSourcePfns.add(source.pfn);

    // 阶段一：收集合法目标页并规划空槽，目标绝不与源自身或已处理源集合重叠
    const candidates: SlabPageInfo[] = [];
    const bucket = targetBuckets.get(`${source.ownerPid}:${source.slotSize}`);
    if (!bucket) continue;
    for (const target of bucket) {
      // 目标绝不能是源自身，否则新旧 vpn 相同，后续 PTE 引用计数增减与解绑会互相干扰。
      if (target.pfn === source.pfn) continue;
      if (!slabPages.has(target.pfn)) continue;
      // 排除本轮已处理源页与已用作目标的页，保证本轮搬移方向构成无环流向。
      if (processedSourcePfns.has(target.pfn) || usedTargetPfns.has(target.pfn)) continue;
      // 再次复核目标页实时未钉住且非满非空（分桶之后状态若变化在此拦截）。
      if (target.pinnedSlotCount !== 0 || target.liveSlots >= target.totalSlots || target.liveSlots <= 0) continue;
      if (!opts.isGlobalBranch) {
        // 分区模式下额外要求同寿命区且同推断寿命档，保证合并不破坏页级寿命纯度。
        if (target.ownerZone !== source.ownerZone) continue;
        if (target.pageLifeClass !== source.pageLifeClass) continue;
      }
      candidates.push(target);
    }
    // 按字典序优先级排序：双向调用 isBetterTarget 而非只比一次，保证比较器在相等键时对称返回 false。
    candidates.sort((a, b) => {
      if (isBetterTarget(a, b, source.clusterSiteId, opts.isGlobalBranch)) return -1;
      if (isBetterTarget(b, a, source.clusterSiteId, opts.isGlobalBranch)) return 1;
      return a.pfn - b.pfn;
    });

    // 贪心累加排序后各目标页的空槽容量，一旦累计空槽够装下源页全部活槽即停止挑选目标。
    const plannedTargets: SlabPageInfo[] = [];
    let availableTargetSlots = 0;
    for (const target of candidates) {
      if (availableTargetSlots >= source.liveSlots) break;
      plannedTargets.push(target);
      availableTargetSlots += target.totalSlots - target.liveSlots;
    }

    if (availableTargetSlots < source.liveSlots) continue; // 空槽不够整页腾空则整源跳过
    if (movedSlots + source.liveSlots > slotBudget) continue; // 单次搬移槽预算不足则跳过

    // 阶段二：原子搬移源页全部存活槽（循环结束后源页 liveSlots 必为 0）
    const sourceTable = ctx.getPrivateTable(source.ownerPid);
    let plannedCursor = 0;
    let currentTarget: SlabPageInfo | undefined = plannedTargets[0];
    for (let oldSlot = 0; oldSlot < source.slotBlocks.length; oldSlot += 1) {
      const blockId = source.slotBlocks[oldSlot];
      // 空槽（0 或 undefined）不占 liveSlots，直接跳过。
      if (blockId === undefined || blockId === 0) continue;
      const b = ctx.getBlock(blockId);
      // 防御性跳过不存在或已释放记录，保证只搬存活句柄。
      if (!b || b.freed) continue;

      // 当前目标页已满时推进到下一个规划目标页；游标只前进不回退，确保单调装入。
      while (currentTarget && (currentTarget.liveSlots >= currentTarget.totalSlots || plannedCursor >= plannedTargets.length)) {
        plannedCursor += 1;
        currentTarget = plannedTargets[plannedCursor];
      }
      if (!currentTarget) break; // 规划已保证空槽充足，正常不可达
      const target = currentTarget;
      const newSlot = findFirstFreeSlot(target);
      if (newSlot < 0) continue;
      // 登记目标页已参与接收，阻止它在后续外层循环中被当作源页再次搬出。
      usedTargetPfns.add(target.pfn);

      // ① 确保目标映射项存在，取源 vpn_new / vpn_old
      let vpnNew = sourceTable.pfnToVpn.get(target.pfn);
      if (vpnNew === undefined) {
        // 正常非空目标页必有映射；若缺失则在本进程私有页表分配一个新 vpn 并以 refCount=0 建项，随后逐槽 +1。
        const allocated = allocateVpnSegment(sourceTable, 1);
        if (allocated === null) continue;
        vpnNew = allocated;
        setPageMapping(sourceTable, vpnNew, target.pfn, 0, target.ownerZone);
      }
      const vpnOld = sourceTable.pfnToVpn.get(source.pfn);
      // 源映射必须存在且不能与目标映射相同，否则说明映射账本异常，放弃本次搬槽以保护一致性。
      if (vpnOld === undefined || vpnOld === vpnNew) continue;
      const pteSrc = sourceTable.pageTable.get(vpnOld);
      const pteDst = sourceTable.pageTable.get(vpnNew);
      if (!pteSrc || !pteDst) continue;

      // ② 更新两页槽位账本
      source.slotBlocks[oldSlot] = 0;
      source.liveSlots -= 1;
      target.slotBlocks[newSlot] = b.blockId;
      target.liveSlots += 1;
      source.lastTouchTick = ctx.tick;
      target.lastTouchTick = ctx.tick;
      ctx.syncPartialIndex(source);
      ctx.syncPartialIndex(target);

      // ③ 更新块句柄记录字段（vpnBase 同步更新，blockId 与 handleHolders 不变）
      b.pfns = [target.pfn];
      b.slotIndex = newSlot;
      // vaddr 与 vpnBase 必须同源同步更新：下次凭句柄访问时按 floor(vaddr/4096) 查 PTE 精确落到新物理槽。
      b.vaddr = vpnNew * PAGE_SIZE + newSlot * b.slotSize;
      b.vpnBase = vpnNew;
      b.vpnCount = 1;
      b.lastTouchTick = ctx.tick;

      // ④ 同一私有页表内两个 PTE 引用计数同步增减
      pteSrc.refCount -= 1;
      pteDst.refCount += 1;
      movedSlots += 1;
    }

    // ⑥ 源页腾空统一回收（解绑 PTE、反查表、归还位图并按 poolMode 还池）
    if (source.liveSlots === 0 && slabPages.has(source.pfn)) {
      // 只有整页 liveSlots 真正归 0（此时 PTE_src.refCount 也已同步归 0）才执行整页解绑与还池，绝不半途删 PTE。
      ctx.recycleEmptyPage(source);
      reclaimedPages += 1;
    }
  }

  return { movedSlots, reclaimedPages };
}
