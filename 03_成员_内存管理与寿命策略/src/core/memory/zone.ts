/**
 * 寿命标签区配置与运行时容器（设计 §4.2、§4.3、§4.4）。
 * 统一维护整数下标与字符串 ZoneId 的唯一换算、K=2/3/5 预设及区索引账本。
 */
// LifeBucket 在此处仅作类型契约参考，运行时只用 ZoneConfig 等结构，故全部以 type 方式导入。
import type { LifeBucket, SlabPageInfo, ZoneConfig, ZoneId } from '../../../../01_组长_架构与内核/src/core/types';

// 物理页片固定 4096 字节，是所有槽位切分、页表偏移与字节守恒计算的基本单位。
export const PAGE_SIZE = 4096;
// 六种槽尺寸均整除 4096，保证每个小对象槽完整落在单页内、永不跨页，从而槽虚拟地址偏移恒等于槽号乘槽宽。
export const SLOT_SIZES: readonly number[] = [64, 128, 256, 512, 1024, 2048];

/** 运行时寿命区容器：ownedPfns 仅收非空页，privateFreePfns 与 infrastructureInUsePfns 仅 G3 非空。 */
export interface ZoneRuntime {
  // 本区静态配置（标识、颜色、寿命桶类别与中性参考分），运行期不修改。
  cfg: ZoneConfig;
  // 本区名下非空页片集合；I2 要求页内 liveSlots >= 1，一旦腾空立即移除。
  ownedPfns: Set<number>;
  // G3 专属：本区固定配额中尚未分配给非空页的私有空闲片集合，非 G3 模式恒为空。
  privateFreePfns: Set<number>;
  // G3 专属：从本区私有池临时借给基础设施栈、尚未归还的物理片集合。
  infrastructureInUsePfns: Set<number>;
  // 按槽尺寸档索引本区所有非空 Slab 页，避免每次分配全表扫描所有页片。
  slabPagesByClass: Map<number, Set<number>>;
  // 按首块站点标识索引本区“0 < liveSlots < totalSlots”的未满 Slab 页，服务聚簇与诊断查询。
  partialPagesBySite: Map<string, Set<number>>;
}

/** 按 K 构建冻结的寿命区配置数组（§4.3 表）。 */
export function buildZoneConfigs(k: 2 | 3 | 5): ZoneConfig[] {
  if (k === 2) {
    // K=2 粗二分无普通区：中性分设为 450/550，使低置信度请求自然略偏向慢区，避免快区无效积压。
    return [
      { id: 'Z_FAST', labelName: '快区(短寿命)', shortName: '快', colorHex: '#FF6B4A', classBucket: 'FAST', neutralScorePermille: 450 },
      { id: 'Z_SLOW', labelName: '慢区(长寿命)', shortName: '慢', colorHex: '#3B82F6', classBucket: 'SLOW', neutralScorePermille: 550 },
    ];
  }
  if (k === 5) {
    // K=5 细分配置只在高置信度（概率千分比 >= 820）时把极快/极慢推向超快/超慢子区，其余回流普通档区。
    return [
      { id: 'Z_UFAST', labelName: '超快区(高置信短寿细分)', shortName: '超快', colorHex: '#FBBF24', classBucket: 'UFAST', neutralScorePermille: 450 },
      { id: 'Z_FAST', labelName: '快区(短寿命)', shortName: '快', colorHex: '#FF6B4A', classBucket: 'FAST', neutralScorePermille: 450 },
      { id: 'Z_NORMAL', labelName: '普通区(中寿命)', shortName: '普通', colorHex: '#10B981', classBucket: 'NORMAL', neutralScorePermille: 850 },
      { id: 'Z_SLOW', labelName: '慢区(长寿命)', shortName: '慢', colorHex: '#3B82F6', classBucket: 'SLOW', neutralScorePermille: 450 },
      { id: 'Z_USLOW', labelName: '超慢区(高置信长寿细分)', shortName: '超慢', colorHex: '#6366F1', classBucket: 'USLOW', neutralScorePermille: 450 },
    ];
  }
  // 默认 K=3：普通区中性分 850 较高，低置信 UNKNOWN 经置信度收缩后稳定落普通区，保护快/慢区纯度。
  return [
    { id: 'Z_FAST', labelName: '快区(短寿命)', shortName: '快', colorHex: '#FF6B4A', classBucket: 'FAST', neutralScorePermille: 450 },
    { id: 'Z_NORMAL', labelName: '普通区(中寿命)', shortName: '普通', colorHex: '#10B981', classBucket: 'NORMAL', neutralScorePermille: 850 },
    { id: 'Z_SLOW', labelName: '慢区(长寿命)', shortName: '慢', colorHex: '#3B82F6', classBucket: 'SLOW', neutralScorePermille: 450 },
  ];
}

// 由配置数组派生运行时账本容器；数组下标即 zones 内部整数编码，与 owner[pfn] 取值 0..K-1 严格对应。
export function createZoneRuntimes(k: 2 | 3 | 5): ZoneRuntime[] {
  return buildZoneConfigs(k).map((cfg) => ({
    // 每个区持有独立 cfg 引用与六套空集合，初始全部归零体现零预留起步。
    cfg,
    ownedPfns: new Set<number>(),
    privateFreePfns: new Set<number>(),
    infrastructureInUsePfns: new Set<number>(),
    slabPagesByClass: new Map<number, Set<number>>(),
    partialPagesBySite: new Map<string, Set<number>>(),
  }));
}

/** 字符串 ZoneId 转 zones 数组下标，找不到返回 -1。 */
export function findZoneIndex(zones: readonly ZoneRuntime[], zoneId: ZoneId): number {
  // K 最大仅 5，线性查找开销极小；统一在此转换可避免把字符串 ID 误写进只存整数的 owner 数组。
  for (let i = 0; i < zones.length; i += 1) {
    if (zones[i]!.cfg.id === zoneId) return i;
  }
  return -1;
}

// 整数下标反查字符串 ZoneId；越界或 GLOBAL 模式下回退返回 'GLOBAL'，保证渲染与标签字段总有合法字符串。
export function zoneIndexToId(zones: readonly ZoneRuntime[], idx: number): ZoneId {
  return zones[idx]?.cfg.id ?? 'GLOBAL';
}

/** 同步区内的 Slab 页尺寸档与未满站点索引（不含 ownedPfns 增减）。 */
export function indexSlabPage(zone: ZoneRuntime, page: SlabPageInfo): void {
  // 先按尺寸档取页桶；新尺寸档首次出现时才创建集合，减少无效空桶。
  let byClass = zone.slabPagesByClass.get(page.slotSize);
  if (!byClass) {
    byClass = new Set<number>();
    zone.slabPagesByClass.set(page.slotSize, byClass);
  }
  byClass.add(page.pfn);
  // 新建页无论首槽是否已放入都走一次未满站点同步，保持两个索引口径一致。
  syncSlabPartialSite(zone, page);
}

// 单独同步站点未满页索引：在每次放槽、释放槽或搬移槽后调用，确保索引只反映当前未满状态。
export function syncSlabPartialSite(zone: ZoneRuntime, page: SlabPageInfo): void {
  const siteMap = zone.partialPagesBySite;
  const existing = siteMap.get(page.clusterSiteId);
  // 严格定义“部分占用”为 0 < liveSlots < totalSlots：满页与 0 活槽页均不属于未满候选集。
  const isPartial = page.liveSlots < page.totalSlots && page.liveSlots > 0;
  if (isPartial) {
    if (existing) existing.add(page.pfn);
    else siteMap.set(page.clusterSiteId, new Set<number>([page.pfn]));
  } else if (existing) {
    // 页变满时立即从站点未满桶移除，避免后续选页拿到满页再二次过滤。
    existing.delete(page.pfn);
    // 桶空即删键，防止长期运行积累大量历史 allocSiteId 空集合导致内存与遍历膨胀。
    if (existing.size === 0) siteMap.delete(page.clusterSiteId);
  }
}

// 物理片整片退出占用（腾空回收）时彻底摘除该页在两个索引中的痕迹；ownedPfns 由池/管理器层同步移除。
export function unindexSlabPage(zone: ZoneRuntime, page: SlabPageInfo): void {
  const byClass = zone.slabPagesByClass.get(page.slotSize);
  if (byClass) {
    byClass.delete(page.pfn);
    // 尺寸档桶清空后删除键，下次新建该尺寸页时再惰性建桶。
    if (byClass.size === 0) zone.slabPagesByClass.delete(page.slotSize);
  }
  const siteMap = zone.partialPagesBySite;
  const existing = siteMap.get(page.clusterSiteId);
  if (existing) {
    existing.delete(page.pfn);
    if (existing.size === 0) siteMap.delete(page.clusterSiteId);
  }
}
