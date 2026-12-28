/**
 * 物理页片池抽象（设计 §4.2、§4.4、§6.3、§6.5）。
 * 统一封装公共 FreePool、G3 各区私有 privateFreePfns 与基础设施借用集合，owner 数组只存整数编码。
 */
// 仅依赖 ZoneId 类型与区下标换算工具，物理池本身不做寿命推断，职责严格限定在片源分配与原路归还。
import type { ZoneId } from '../../../../01_组长_架构与内核/src/core/types';
import { findZoneIndex, type ZoneRuntime } from './zone';

// 三种互斥池模式：GLOBAL 全局混放基线（owner=-2）、G3_QUOTA 固定私有配额、LIFETIME_ZONES 零预留共享公共池。
export type PoolMode = 'GLOBAL' | 'G3_QUOTA' | 'LIFETIME_ZONES';

// 取集合中最小 PFN：手动循环而非每次排序，单片领取只需 O(|S|) 且结果与 Set 插入顺序无关。
function smallestOf(set: Set<number>): number | null {
  let best: number | null = null;
  for (const value of set) {
    if (best === null || value < best) best = value;
  }
  return best;
}

/**
 * 从 preferredStart 起按“地址不减、到末尾回绕”的顺序找第一个空闲 PFN。
 *
 * Next Fit 不仅要在半满 Slab 页之间循环搜索，新建页从 FreePool 领空片时也必须延续
 * 同一游标；否则每次都拿最小 PFN 会把 Next Fit 偷偷退化成 First Fit。集合遍历顺序
 * 不参与裁决，全部用整数比较，故结果与 Set 的插入历史无关。
 */
function firstAtOrAfter(set: Set<number>, preferredStart: number): number | null {
  let firstAbove: number | null = null;
  let smallestBelow: number | null = null;
  for (const pfn of set) {
    if (pfn >= preferredStart) {
      // 位于起点之后的候选只保留数值最小者，避免排序整张池。
      if (firstAbove === null || pfn < firstAbove) firstAbove = pfn;
    } else if (smallestBelow === null || pfn < smallestBelow) {
      // 回绕区单独记录最小值；只有起点之后没有任何空框时才使用它。
      smallestBelow = pfn;
    }
  }
  return firstAbove ?? smallestBelow;
}

// 取最小的 n 个 PFN：供跨区栈借用或整组公共池领取使用，数值升序排序保证确定性。
function smallestNOf(set: Set<number>, n: number): number[] {
  const arr = Array.from(set);
  arr.sort((a, b) => a - b);
  return arr.slice(0, n);
}

/** G3 4096 标准配额；其它 totalFrames 按比例向下取整并把余数给最后一区。 */
export function computeG3Quotas(zones: readonly ZoneRuntime[], totalFrames: number): number[] {
  const k = zones.length;
  // 预设配额在 4096 规模下精确配平（K=3 为 1365+1366+1365=4096，K=2 为 2048+2048，K=5 余 1 归末区）。
  const basePreset = k === 3 ? [1365, 1366, 1365] : k === 2 ? [2048, 2048] : k === 5 ? [819, 819, 819, 819, 820] : zones.map(() => Math.floor(4096 / k));
  // 非 4096 物理容量按比例向下取整，避免直接照搬 4096 配额导致总和超过物理总量。
  const quotas = basePreset.map((q) => Math.floor((q * totalFrames) / 4096));
  let sum = 0;
  for (const q of quotas) sum += q;
  // 向下取整产生的舍入余量全部补给最后一区，严格保证各配额之和恒等于 totalFrames。
  if (quotas.length > 0) quotas[quotas.length - 1] = (quotas[quotas.length - 1] ?? 0) + (totalFrames - sum);
  return quotas;
}

export class PagePool {
  // 物理片整数归属账本：-1 公共 FreePool，-2 全局混放占用，0..K-1 寿命区数组下标。
  readonly owner: Int16Array;
  // 公共空闲片池 FreePool：G3 模式下恒为空集，是零预留双栈模型的公共余量 f。
  readonly freeFrames = new Set<number>();
  // G3 栈借用片原属区索引表：仅栈借出期间记录来源区下标，归还后复位 -1，保证原路原池归还。
  readonly infraOriginZone: Int16Array;
  // O(1) 布尔标记：pfn 是否处于 G3 私有空闲池，供渲染 flagBits 第 8 位与自检核对免扫集合。
  readonly inPrivateFree: Uint8Array;
  // O(1) 布尔标记：pfn 是否正被基础设施栈借用，供渲染 flagBits 第 16 位与自检快速核对。
  readonly inInfraUse: Uint8Array;
  quotas: number[] = [];
  // 物理片实际进入公共 FreePool 的累计次数（不含 G3 回本区私有池）。
  pageRecycleCount = 0;
  // GLOBAL 模式下 owner === -2 的片数冗余计数，使 GLOBAL 守恒自检无需每次全扫 4096 项。
  globalOwnedCount = 0;
  poolMode: PoolMode;

  constructor(
    readonly totalFrames: number,
    readonly zones: ZoneRuntime[],
    poolMode: PoolMode,
    readonly getFallbackZoneId: () => ZoneId,
  ) {
    // 按片数分配定长数组；默认初值 0 不代表归属，随后立即由 configure 统一填 -1 或区号。
    this.owner = new Int16Array(totalFrames);
    this.infraOriginZone = new Int16Array(totalFrames);
    this.inPrivateFree = new Uint8Array(totalFrames);
    this.inInfraUse = new Uint8Array(totalFrames);
    this.poolMode = poolMode;
    this.configure(poolMode);
  }

  /** 初始化/重置全部物理页归属与空闲池（切策略重建时调用）。 */
  configure(poolMode: PoolMode): void {
    this.poolMode = poolMode;
    // 全部归属复位为公共空闲 -1，G3 分支随后再改写为所属区索引。
    this.owner.fill(-1);
    this.infraOriginZone.fill(-1);
    this.inPrivateFree.fill(0);
    this.inInfraUse.fill(0);
    this.freeFrames.clear();
    this.pageRecycleCount = 0;
    this.globalOwnedCount = 0;
    // 同步清空各区集合与页索引缓存，保证切换策略模式时不残留上一模式的页归属记录。
    for (const z of this.zones) {
      z.ownedPfns.clear();
      z.privateFreePfns.clear();
      z.infrastructureInUsePfns.clear();
      z.slabPagesByClass.clear();
      z.partialPagesBySite.clear();
    }
    if (poolMode === 'G3_QUOTA') {
      // G3 在初始化时一次性把全部物理片预分给各区私有池：公共 FreePool 保持为空（size 恒为 0）。
      this.quotas = computeG3Quotas(this.zones, this.totalFrames);
      let cursor = 0;
      for (let z = 0; z < this.zones.length; z += 1) {
        const quota = this.quotas[z] ?? 0;
        for (let k = 0; k < quota && cursor < this.totalFrames; k += 1, cursor += 1) {
          // G3 中 owner[pfn] 初始即写为区号 z 且终身不变；空闲片先放进 privateFreePfns 并标记私有空闲。
          this.owner[cursor] = z;
          this.zones[z]!.privateFreePfns.add(cursor);
          this.inPrivateFree[cursor] = 1;
        }
      }
    } else {
      // 非 G3 模式零预留：所有片初始全进公共 FreePool，各区配额为 0、ownedPfns 全空，用多少向公共池领多少。
      this.quotas = this.zones.map(() => 0);
      for (let pfn = 0; pfn < this.totalFrames; pfn += 1) {
        this.freeFrames.add(pfn);
      }
    }
  }

  // 将目标寿命区字符串解析为数组下标；若外部传入当前 K 下不存在的区名，回退到配置的 fallback 区，再兜底 0 号区。
  private resolveZoneIdx(targetZone: ZoneId): number {
    const idx = findZoneIndex(this.zones, targetZone);
    if (idx >= 0) return idx;
    const fbIdx = findZoneIndex(this.zones, this.getFallbackZoneId());
    return fbIdx >= 0 ? fbIdx : 0;
  }

  /** 业务/内核组片源可用片数：G3 取本区私有空闲池，其余取公共 FreePool。 */
  availablePoolSize(targetZone: ZoneId): number {
    if (this.poolMode === 'G3_QUOTA') {
      // G3 业务分配严禁跨区借用邻区私有空闲片，因此只看目标区自己的 privateFreePfns。
      return this.zones[this.resolveZoneIdx(targetZone)]?.privateFreePfns.size ?? 0;
    }
    // 零预留模式所有寿命区共享同一个公共余量，availablePoolSize 就是全局 FreePool.size。
    return this.freeFrames.size;
  }

  /** 领取单片业务/内核/（G4）栈新片，原子完成来源池移除 + 归属账本更新。 */
  takeFrameFromPool(targetZone: ZoneId, preferredStart?: number): number | null {
    const zIdx = this.resolveZoneIdx(targetZone);
    if (this.poolMode === 'G3_QUOTA') {
      const zone = this.zones[zIdx];
      if (!zone) return null;
      // G3 从本区私有空闲池取最小 PFN：离开 privateFreePfns 进入非空 ownedPfns，两集合保持互斥。
      const pfn = smallestOf(zone.privateFreePfns);
      if (pfn === null) return null;
      zone.privateFreePfns.delete(pfn);
      this.inPrivateFree[pfn] = 0;
      zone.ownedPfns.add(pfn);
      // G3 中 owner[pfn] 初始化后全生命周期不变，此处保持不动
      return pfn;
    }
    // 非 G3 默认从公共 FreePool 领最小 PFN；Next Fit 传入游标时改为从该地址向后
    // 环回找第一片空闲页。无论哪种选取方式都先删除再改 owner，防止重复领取。
    const pfn = preferredStart === undefined
      ? smallestOf(this.freeFrames)
      : firstAtOrAfter(this.freeFrames, ((Math.trunc(preferredStart) % this.totalFrames) + this.totalFrames) % this.totalFrames);
    if (pfn === null) return null;
    this.freeFrames.delete(pfn);
    if (this.poolMode === 'GLOBAL') {
      // 全局混放基线不占任何寿命区名额，只标 owner=-2 并累加全局占用计数（不写任何 ownedPfns）。
      this.owner[pfn] = -2;
      this.globalOwnedCount += 1;
    } else {
      // 寿命分区模式（含 G4 栈页落 fallback 区）：记 owner 为本区整数下标并加入该区 ownedPfns，完成计数层 grow。
      this.owner[pfn] = zIdx;
      this.zones[zIdx]!.ownedPfns.add(pfn);
    }
    return pfn;
  }

  /** 基础设施栈整组取片（§4.2 I1-G3 与 §4.5 第 2 条）。 */
  allocStackFrames(npages: number, fallbackZoneId: ZoneId): number[] | null {
    // 页数必须是正整数，非法请求不触碰任何池状态。
    if (!Number.isInteger(npages) || npages <= 0) return null;
    if (this.poolMode === 'G3_QUOTA') {
      // G3 栈属于基础设施通道，允许跨区从所有区 privateFreePfns 的并集临时借片；已借出的片不在集合中故自动跳过。
      let totalAvail = 0;
      const all: number[] = [];
      for (const z of this.zones) {
        totalAvail += z.privateFreePfns.size;
        for (const pfn of z.privateFreePfns) all.push(pfn);
      }
      // 总可借片数不足时整组拒绝，交上层栈创建固定间隔重试，不做部分分配。
      if (totalAvail < npages) return null;
      all.sort((a, b) => a - b);
      const chosen = all.slice(0, npages);
      for (const pfn of chosen) {
        // 按片查 owner 找到它的物理来源区（同一栈组的各片允许来自不同区，逐片独立记原属区）。
        const origin = this.owner[pfn] ?? -1;
        if (origin < 0 || origin >= this.zones.length) continue;
        const zone = this.zones[origin]!;
        // 从来源区私有空闲移入基础设施借用集合，不进入 ownedPfns，从而保证三集合两两互斥且并集等于配额。
        zone.privateFreePfns.delete(pfn);
        this.inPrivateFree[pfn] = 0;
        zone.infrastructureInUsePfns.add(pfn);
        this.inInfraUse[pfn] = 1;
        this.infraOriginZone[pfn] = origin;
        // owner[pfn] 保持 origin 不变
      }
      return chosen;
    }
    // 非 G3 栈直接从公共 FreePool 取最小 npages 片：分区模式归 fallbackZoneId（栈页也满足非空 I2），全局模式标 -2。
    if (this.freeFrames.size < npages) return null;
    const chosen = smallestNOf(this.freeFrames, npages);
    const zIdx = this.resolveZoneIdx(fallbackZoneId);
    for (const pfn of chosen) {
      this.freeFrames.delete(pfn);
      if (this.poolMode === 'GLOBAL') {
        // GLOBAL 栈页也只标 -2，不写任何寿命区 ownedPfns，保证全局模式各区 ownedPfns 全空。
        this.owner[pfn] = -2;
        this.globalOwnedCount += 1;
      } else {
        this.owner[pfn] = zIdx;
        this.zones[zIdx]!.ownedPfns.add(pfn);
      }
    }
    return chosen;
  }

  /** 非栈 Frame-Group 单片归还（Slab 腾空物理片也复用本函数的池归还部分）。 */
  returnNonStackFrame(pfn: number): void {
    if (this.poolMode === 'G3_QUOTA') {
      // G3 非空页腾空后只是从 ownedPfns 退回本区 privateFreePfns，owner 不变、物理片不流入公共池（符合 I2-G3）。
      const z = this.owner[pfn] ?? -1;
      if (z >= 0 && z < this.zones.length) {
        const zone = this.zones[z]!;
        zone.ownedPfns.delete(pfn);
        zone.privateFreePfns.add(pfn);
        this.inPrivateFree[pfn] = 1;
      }
      // G3 分支到此必须直接 return：不能落入下方公共 FreePool 归还逻辑，否则公共池会被污染出非空片。
      return;
    }
    // 非 G3：先从可能所属的区 ownedPfns 移除（全局模式各区集合本就为空，删除为无害空操作），再复位 owner=-1。
    const z = this.owner[pfn] ?? -1;
    if (z >= 0 && z < this.zones.length) this.zones[z]!.ownedPfns.delete(pfn);
    this.owner[pfn] = -1;
    // 幂等护栏：仅当该片原本不在 FreePool 时才加入并计数，防止重复归还虚增空闲片数破坏 4096 守恒。
    if (!this.freeFrames.has(pfn)) {
      this.freeFrames.add(pfn);
      this.pageRecycleCount += 1;
      if (this.poolMode === 'GLOBAL') this.globalOwnedCount = Math.max(0, this.globalOwnedCount - 1);
    }
  }

  /** 栈 Frame-Group 单片归还：G3 按 infraOriginZone 原路回原私有池，其它模式回公共池。 */
  returnStackFrame(pfn: number): void {
    if (this.poolMode === 'G3_QUOTA') {
      const origin = this.infraOriginZone[pfn] ?? -1;
      if (origin >= 0 && origin < this.zones.length) {
        const zone = this.zones[origin]!;
        // 先从借入状态三处登记中摘除（infrastructureInUsePfns、标记位、origin 记录），再回到原私有池。
        zone.infrastructureInUsePfns.delete(pfn);
        this.inInfraUse[pfn] = 0;
        this.infraOriginZone[pfn] = -1; // 先把 origin 存入局部常量再复位
        zone.privateFreePfns.add(pfn);
        this.inPrivateFree[pfn] = 1;
        return;
      }
    }
    // 非 G3 模式或缺少有效 origin 记录时，退化为非栈归还路径回公共 FreePool，保证片不丢失。
    this.returnNonStackFrame(pfn);
  }

  // 查询某区私有空闲 PFN 列表：非 G3 恒返回空数组，返回排序副本避免外部修改内部 Set 或受哈希顺序影响。
  getPrivateFreePfns(zoneId: ZoneId): number[] {
    if (this.poolMode !== 'G3_QUOTA') return [];
    const idx = findZoneIndex(this.zones, zoneId);
    if (idx < 0) return [];
    return Array.from(this.zones[idx]!.privateFreePfns).sort((a, b) => a - b);
  }

  // 查询某区非空归属片列表：GLOBAL 模式无寿命区归属概念恒返回空数组。
  getOwnedPfns(zoneId: ZoneId): number[] {
    if (this.poolMode === 'GLOBAL') return [];
    const idx = findZoneIndex(this.zones, zoneId);
    if (idx < 0) return [];
    return Array.from(this.zones[idx]!.ownedPfns).sort((a, b) => a - b);
  }

  // 查询某物理片栈借用来源区：非 G3 或越界 PFN 返回 -1，供自检与界面诊断核对原路归还。
  getInfraOriginZone(pfn: number): number {
    if (this.poolMode !== 'G3_QUOTA') return -1;
    if (pfn < 0 || pfn >= this.totalFrames) return -1;
    return this.infraOriginZone[pfn] ?? -1;
  }

  // 按区统计当前基础设施借用片数：G3 份额条第三段用它保证“非空占用 + 私有空闲 + 栈借用 = 4096”。
  getInfraBorrowCountByZone(): Record<string, number> {
    const result: Record<string, number> = {};
    for (const z of this.zones) {
      result[z.cfg.id] = this.poolMode === 'G3_QUOTA' ? z.infrastructureInUsePfns.size : 0;
    }
    return result;
  }

  // O(1) 判断是否为 G3 私有空闲片（供渲染与 deep 自检调用）。
  isPrivateFreeFrame(pfn: number): boolean {
    return this.inPrivateFree[pfn] === 1;
  }

  // O(1) 判断是否为基础设施借用片（位 8 与位 16 因集合互斥绝不会同时点亮）。
  isInfraFrame(pfn: number): boolean {
    return this.inInfraUse[pfn] === 1;
  }
}
