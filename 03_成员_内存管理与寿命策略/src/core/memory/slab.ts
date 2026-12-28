/**
 * Slab 页槽位与选页纯规则（设计 §4.4、§6.3、§6.5）。
 * 只读 SlabPageInfo 公开字段，绝不引用页对象上不存在的 mappingScope。
 */
// 类型与常量分离导入：本文件全部为纯函数选页规则，不直接触碰物理池或页表全局状态。
import type { KernelAllocRequest, LifeClass, PageKind, SlabPageInfo } from '../../../../01_组长_架构与内核/src/core/types';
import { PAGE_SIZE, SLOT_SIZES } from './zone';

// 将申请字节数向上归到最小可容纳的槽尺寸档，减少槽内尺寸取整浪费（如 65B 归 128B 档而非 256B）。
export function slotSizeFor(sizeBytes: number): number {
  // SLOT_SIZES 已按升序排列，首个不小于申请值的候选即最紧配合适档位。
  for (const candidate of SLOT_SIZES) {
    if (candidate >= sizeBytes) return candidate;
  }
  // 超过 2048B 返回 0 作为“非 Slab 小槽”哨兵，交由调用方走独占整片组 Frame-Group 通道。
  return 0;
}

// 计算一页可切出的总槽数；仅对合法正档位使用整除，槽宽均整除 4096 故无余数损失。
export function totalSlotsForSlotSize(slotSize: number): number {
  return slotSize > 0 ? Math.floor(PAGE_SIZE / slotSize) : 1;
}

// 请求页类别三选一：内核自有优先判 KERNEL，其次按共享标志区分共享用户页与私有用户页。
export function requestPageKind(req: KernelAllocRequest): PageKind {
  if (req.isKernelOwned) return 'KERNEL';
  return req.isShared ? 'USER_SHARED' : 'USER_PRIVATE';
}

// 顺序找首个 blockId 为 0 的空槽：最低下标优先保证放置位置确定，且槽 0 起的偏移计算可直接复核。
export function findFirstFreeSlot(page: SlabPageInfo): number {
  for (let i = 0; i < page.slotBlocks.length; i += 1) {
    if (page.slotBlocks[i] === 0) return i;
  }
  // 无空槽返回 -1，调用方必须先判断非负再写 slotBlocks，防止把属性写到数组非索引位置。
  return -1;
}

/** 通用页类别与纯度兼容判断（不含寿命档与区边界）。 */
export function isPageCompatibleForRequest(page: SlabPageInfo, req: KernelAllocRequest, reqKind: PageKind, slotSize: number): boolean {
  // 槽尺寸档与页类别必须严格相等：不同尺寸混放会破坏槽偏移公式，跨类别混放会破坏映射域纯度。
  if (page.slotSize !== slotSize || page.pageKind !== reqKind) return false;
  // 只挑“部分占用”页（1 <= liveSlots < totalSlots）：满页无空槽，0 活槽页按铁律应立即回收而不留池。
  if (page.liveSlots >= page.totalSlots || page.liveSlots <= 0) return false;
  // 非共享私有页要求同进程 PID：确保合并腾空时只改这一个进程的页表，无需跨地址空间同步。
  if (reqKind === 'USER_PRIVATE') return page.ownerPid === req.pid;
  // 共享页与内核页统一约定 ownerPid = -1 作为非私有归属标记。
  return page.ownerPid === -1;
}

/** 分区/G3 候选页过滤（§6.3 情况 A 第 1 步，四档 pageLifeClass 硬过滤）。 */
export function filterLifetimeCandidates(pages: Iterable<SlabPageInfo>, req: KernelAllocRequest, slotSize: number, reqKind: PageKind, lifeClass: LifeClass): SlabPageInfo[] {
  const result: SlabPageInfo[] = [];
  for (const page of pages) {
    // 先做页类别、尺寸档、进程纯度与未满检查，淘汰结构不兼容页。
    if (!isPageCompatibleForRequest(page, req, reqKind, slotSize)) continue;
    // 寿命档硬过滤对 FAST/NORMAL/SLOW/UNKNOWN 四档一视同仁：UNKNOWN 也绝不兜底塞进已知寿命档页。
    if (page.pageLifeClass !== lifeClass) continue;
    result.push(page);
  }
  return result;
}

// 选页结果同时返回是否命中第一键站点聚簇，供上层精确填写 reasonCode 而不必重新比较字符串。
export interface LifetimePickResult {
  // 最终选中的未满兼容页。
  page: SlabPageInfo;
  // 仅当聚簇键启用且选中页站点与请求站点一致时为 true。
  siteKeyHit: boolean;
}

/** 分区/G3 三键字典序选页：① 聚簇键（开关开且非 UNKNOWN）② 剩余空槽最少 ③ 最小 pfn。 */
export function pickLifetimePage(candidates: readonly SlabPageInfo[], req: KernelAllocRequest, lifeClass: LifeClass, enableCluster: boolean): LifetimePickResult | null {
  // 候选为空直接返回 null，由上层触发领新物理片流程。
  if (candidates.length === 0) return null;
  // UNKNOWN 寿命方向不明，不做站点聚簇优先，避免把尚未学清的上下文强行捆在一起。
  const useSiteKey = enableCluster && lifeClass !== 'UNKNOWN';
  // 以首个候选为擂主做线性扫描，只在严格更优时替换，避免依赖输入集合迭代顺序或排序稳定性。
  let best = candidates[0]!;
  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    if (isLifetimeBetter(candidate, best, req.allocSiteId, useSiteKey)) best = candidate;
  }
  // siteKeyHit 与实际比较规则同源计算，保证决策原因与真实选页依据一致。
  const siteKeyHit = useSiteKey && best.clusterSiteId === req.allocSiteId;
  return { page: best, siteKeyHit };
}

// 三键字典序比较器：返回 true 表示 a 严格优于 b。
function isLifetimeBetter(a: SlabPageInfo, b: SlabPageInfo, siteId: string, useSiteKey: boolean): boolean {
  if (useSiteKey) {
    // 第一键：同站点页编码 1、异站点页编码 0，编码大者胜；同分才进入下一键。
    const sa = a.clusterSiteId === siteId ? 1 : 0;
    const sb = b.clusterSiteId === siteId ? 1 : 0;
    if (sa !== sb) return sa > sb;
  }
  // 第二键：剩余空槽更少者优先，尽快把接近满的页填满，减少半满滞留页总数。
  const freeA = a.totalSlots - a.liveSlots;
  const freeB = b.totalSlots - b.liveSlots;
  if (freeA !== freeB) return freeA < freeB;
  // 第三键：最小物理片号 pfn 兜底平局，保证跨运行、跨集合插入顺序结果完全可复现。
  return a.pfn < b.pfn;
}

/** G1 首次适应：最小 pfn 页。 */
export function pickFirstFitPage(candidates: readonly SlabPageInfo[]): SlabPageInfo | null {
  let best: SlabPageInfo | null = null;
  for (const page of candidates) {
    // 传统 First-Fit 不看剩余空槽与站点，只按物理页号最小者先取，作为无感知基线。
    if (!best || page.pfn < best.pfn) best = page;
  }
  return best;
}

/** G2 最佳适应：剩余空槽最少、再最小 pfn。 */
export function pickBestFitPage(candidates: readonly SlabPageInfo[]): SlabPageInfo | null {
  let best: SlabPageInfo | null = null;
  for (const page of candidates) {
    // 首元素直接占位，避免为空值额外写分支逻辑。
    if (!best) {
      best = page;
      continue;
    }
    // G2 最佳适应按“最满优先”收缩空洞，但不设寿命边界，允许不同寿命对象混住同页。
    const freeA = page.totalSlots - page.liveSlots;
    const freeB = best.totalSlots - best.liveSlots;
    if (freeA < freeB || (freeA === freeB && page.pfn < best.pfn)) best = page;
  }
  return best;
}

/**
 * GLOBAL 混放模式下可供对比界面直接选择的 Slab 放置算法。
 *
 * SITE 是 SimOS 原有的“同调用站点优先”实验组；其余五项是操作系统教材中最常见的
 * 连续/分区放置思想在 Slab 页候选集上的等价实现。这里先冻结成独立类型，避免
 * MemoryManager、预设表和界面分别维护一份容易拼错的字符串。
 */
export type GlobalSlabMode = 'FF' | 'BF' | 'WF' | 'NF' | 'QF' | 'SITE';

/**
 * 最坏适应（Worst Fit）选页。
 *
 * “剩余空间最大”等价于“本页剩余空槽最多”：每次优先选择 liveSlots 最少、最空的
 * 兼容 Slab 页，使本次申请后留下的连续空槽尽量多。该策略会故意保留较多半满页，
 * 因而通常比 Best Fit 更容易消耗物理片；它在这里用于提供可证伪的经典对照，
 * 而不是被悄悄改成另一种“更省内存”的算法。
 *
 * 平局固定取最小 pfn，保证相同输入在不同机器、不同 Set 插入顺序下结果一致。
 */
export function pickWorstFitPage(candidates: readonly SlabPageInfo[]): SlabPageInfo | null {
  let best: SlabPageInfo | null = null;
  for (const page of candidates) {
    if (!best) {
      best = page;
      continue;
    }
    const freeA = page.totalSlots - page.liveSlots;
    const freeB = best.totalSlots - best.liveSlots;
    if (freeA > freeB || (freeA === freeB && page.pfn < best.pfn)) best = page;
  }
  return best;
}

/** Next Fit 选页结果同时带回下一次扫描起点，调用方无需重复计算环回规则。 */
export interface NextFitPickResult {
  /** 本轮选中的兼容页；整个 PFN 环均无候选时为 null。 */
  page: SlabPageInfo | null;
  /**
   * 下一次扫描起点。选中后位于所选 pfn 的后一格；未选中时保持规范化后的旧游标，
   * 便于诊断且不让一次失败申请意外跳过大半物理地址空间。
   */
  nextCursor: number;
}

/**
 * 循环首次适应（Next Fit）选页。
 *
 * First Fit 每次都从最低地址重新开始，Next Fit 则从“上次分配位置之后”沿 PFN 环
 * 向后找第一个可容纳请求的兼容页，到末尾后回绕到 0。它避免反复挤压低地址区域，
 * 但局部性会随游标移动而变化，因此必须维护游标状态，不能实现成无状态的 First Fit。
 *
 * @param candidates 已完成尺寸档、页类别、进程纯度与未满过滤的兼容页
 * @param cursor 上次分配页的后一格；允许传任意整数并在此规范化为 [0,totalFrames)
 * @param totalFrames 当前物理页框总数，必须为正整数
 */
export function pickNextFitPage(
  candidates: readonly SlabPageInfo[],
  cursor: number,
  totalFrames: number,
): NextFitPickResult {
  if (!Number.isInteger(totalFrames) || totalFrames <= 0) {
    throw new RangeError('Next Fit 的 totalFrames 必须为正整数');
  }
  const normalizedCursor = ((Math.trunc(cursor) % totalFrames) + totalFrames) % totalFrames;
  let best: SlabPageInfo | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const page of candidates) {
    // PFN 超出当前物理容量的脏数据不是合法候选；正常管理器不会产生它，这里保持纯函数健壮。
    if (!Number.isInteger(page.pfn) || page.pfn < 0 || page.pfn >= totalFrames) continue;
    // 环形距离让“游标及其之后”优先、“回绕后的低地址”随后，且完全不依赖 candidates 的迭代顺序。
    const distance = (page.pfn - normalizedCursor + totalFrames) % totalFrames;
    if (distance < bestDistance || (distance === bestDistance && best !== null && page.pfn < best.pfn)) {
      best = page;
      bestDistance = distance;
    }
  }

  if (!best) return { page: null, nextCursor: normalizedCursor };
  return { page: best, nextCursor: (best.pfn + 1) % totalFrames };
}

/**
 * 快速适应（Quick Fit）在当前 Slab 候选集中的选择步骤。
 *
 * 传统 Quick Fit 先按常用容量建立多条空闲链，申请时先查精确链，未命中再查更大链。
 * SimOS 的 globalSlabBySlotSize 已在进入本函数前按 64/128/256/512/1024/2048B
 * 精确分桶。若在桶内仍取最小 pfn，结果会与 G1_FF 完全相同，无法构成诚实对照；
 * 因此这里实现教材 Quick Fit 的“空闲链 LIFO 复用”思想：桶维护最近新开或最近
 * 释放过槽位的页栈，优先复用栈顶仍兼容的页，栈中没有可用页时才退回最小 pfn。
 * recentPfns 按“旧→新”排列；本函数只读不修改，实际压栈/去重在 MemoryManager
 * 的统一分配释放原语里完成，避免纯选页函数偷偷修改输入。
 *
 * @param candidates 已按尺寸档、页类别、进程纯度与未满条件过滤的兼容页
 * @param recentPfns 该尺寸桶的最近使用页栈（旧→新），旧/满/不兼容项会被惰性跳过
 */
export function pickQuickFitPage(
  candidates: readonly SlabPageInfo[],
  recentPfns: readonly number[] = [],
): SlabPageInfo | null {
  if (candidates.length === 0) return null;
  // 用候选 pfn 集合把栈中已满载、被整理回收或属于其它进程的陈旧项安全过滤掉。
  const eligible = new Set<number>();
  for (const page of candidates) eligible.add(page.pfn);
  for (let i = recentPfns.length - 1; i >= 0; i -= 1) {
    const pfn = recentPfns[i]!;
    if (!eligible.has(pfn)) continue;
    // 栈从尾到头就是“最近一次释放/新开”到“更早”的顺序，首个合法项即 Quick Fit 命中。
    return candidates.find((page) => page.pfn === pfn) ?? null;
  }
  // 热页栈为空或全部失效时采用确定性的最小 pfn，保证行为可复现且不误报伪差异。
  return pickFirstFitPage(candidates);
}

/** G6 纯站点聚簇独立三步：① 开关开时先同 allocSiteId 最佳适应 → ② 全局兼容页最佳适应 → ③ null（领新片）。 */
export function pickG6Page(candidates: readonly SlabPageInfo[], req: KernelAllocRequest, enableCluster: boolean): { page: SlabPageInfo | null; siteHit: boolean } {
  if (enableCluster) {
    // 第 1 步：只在同静态调用点页面集合里做最佳适应，命中即返回并标记 siteHit。
    const sitePages = candidates.filter((page) => page.clusterSiteId === req.allocSiteId);
    const siteBest = pickBestFitPage(sitePages);
    if (siteBest) return { page: siteBest, siteHit: true };
  }
  // 第 2 步：站点未命中或开关关闭时退回全局最佳适应（跨站点混填）；第 3 步返回 null 由上层领新片。
  return { page: pickBestFitPage(candidates), siteHit: false };
}
