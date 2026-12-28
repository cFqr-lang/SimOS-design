/**
 * 标准页式虚拟内存映射工具（设计 §3.7）。
 * PTE 仅存 { vpn, pfn, refCount, zoneTag }，地址翻译严格使用 PA = PTE[floor(VA/4096)].pfn*4096 + (VA%4096)。
 */
// 页表项类型与页大小常量导入：本模块只处理虚拟页号与物理片号映射，不感知寿命推断细节。
import type { PageTableEntry, ZoneId } from '../../../../01_组长_架构与内核/src/core/types';
import { PAGE_SIZE } from './zone';

// 进程私有虚拟页号段从 1 起（vpn=0 留作非映射哨兵），上界 399999 与内核段严格不重叠。
export const PRIVATE_VPN_MIN = 1;
export const PRIVATE_VPN_MAX = 399_999;
export const PRIVATE_BITMAP_WORDS = 12_500; // 12500*32 = 400000 位，bit i 对应 vpn = i + 1（覆盖 1..399999）

// 内核页表（页缓存、Socket 缓冲、内核栈）专用号段 400000..699999，释放内核资源不污染用户页表。
export const KERNEL_VPN_MIN = 400_000;
export const KERNEL_VPN_MAX = 699_999;

// 全局共享内存号段 700000..999999：跨进程移交句柄时始终查同一张共享表，不受接收方进程页表差异影响。
export const SHM_VPN_BASE = 700_000;
export const SHM_VPN_MAX = 999_999;

// 全部号段上界小于 100 万页（对应虚拟地址小于 2^32），既防号段冲突也避免 32 位位移溢出；位图长度向上按 32 位字取整。
const KERNEL_SHM_BITMAP_WORDS = Math.ceil((SHM_VPN_MAX - SHM_VPN_BASE + 1) / 32);

/** 一张标准映射表的统一视图（进程私有表、内核表或共享表）。 */
export interface MappingTable {
  // 正向页表 vpn -> PTE，是 MMU 地址翻译的唯一依据。
  pageTable: Map<number, PageTableEntry>;
  // 反向索引 pfn -> vpn，保证同一映射表内一个物理片最多映射到一个 vpn（无页别名）。
  pfnToVpn: Map<number, number>;
  // 号段占用位图：第 (vpn - vpnMin) 位为 1 表示该 vpn 已分配，供连续段快速分配与复用核对。
  vpnBitmap: Uint32Array;
  // 本表号段闭区间下界。
  vpnMin: number;
  vpnMax: number; // 闭区间上界
}

// 包装外部传入的内核页表与反查表，返回独立持有的位图及统一视图；调用方可保留位图引用用于诊断。
export function createKernelMappingTable(
  pageTable: Map<number, PageTableEntry>,
  pfnToVpn: Map<number, number>,
): { table: MappingTable; bitmap: Uint32Array } {
  // 内核号段跨度恰等于共享号段跨度（各 30 万页），故两者复用同一字数组长度常量。
  const bitmap = new Uint32Array(KERNEL_SHM_BITMAP_WORDS);
  return {
    bitmap,
    table: { pageTable, pfnToVpn, vpnBitmap: bitmap, vpnMin: KERNEL_VPN_MIN, vpnMax: KERNEL_VPN_MAX },
  };
}

// 创建全局共享映射表视图：绑定共享专用号段 [700000, 999999]，与私有段、内核段物理隔离。
export function createSharedMappingTable(
  pageTable: Map<number, PageTableEntry>,
  pfnToVpn: Map<number, number>,
): { table: MappingTable; bitmap: Uint32Array } {
  const bitmap = new Uint32Array(KERNEL_SHM_BITMAP_WORDS);
  return {
    bitmap,
    table: { pageTable, pfnToVpn, vpnBitmap: bitmap, vpnMin: SHM_VPN_BASE, vpnMax: SHM_VPN_MAX },
  };
}

// 读位图指定位：越界一律视为未置位，避免负数下标或 undefined 参与位运算产生误判。
export function isBitmapBitSet(bitmap: Uint32Array, bitIndex: number): boolean {
  if (bitIndex < 0) return false;
  const wordIdx = Math.floor(bitIndex / 32);
  const word = bitmap[wordIdx];
  if (word === undefined) return false;
  // 逻辑无符号右移后只取最低 1 位，不受符号位干扰。
  return ((word >>> (bitIndex % 32)) & 1) === 1;
}

// 写位图指定位：按位或/按位与非只改动目标比特，保留同一 32 位字内其它 vpn 的占用状态。
export function setBitmapBit(bitmap: Uint32Array, bitIndex: number, value: boolean): void {
  if (bitIndex < 0) return;
  const wordIdx = Math.floor(bitIndex / 32);
  const word = bitmap[wordIdx];
  if (word === undefined) return;
  const mask = 1 << (bitIndex % 32);
  bitmap[wordIdx] = value ? (word | mask) : (word & ~mask);
}

/** 从号段最低位起找连续 count 个空闲 vpn，置位位图并返回起始 vpn；失败返回 null。 */
export function allocateVpnSegment(table: MappingTable, count: number): number | null {
  // 页数必须为合法正整数；非整数或 0 直接拒绝，防止死循环或分配出非法页段。
  if (!Number.isInteger(count) || count <= 0) return null;
  const capacity = table.vpnMax - table.vpnMin + 1;
  if (count > capacity) return null;
  // maxStart 保证 [start, start+count-1] 不越过容量末尾，闭区间扫描无需额外越界判断。
  const maxStart = capacity - count;
  for (let start = 0; start <= maxStart; start += 1) {
    // 起点已占用则整段必然不可用，直接跳到下一个起点，减少内层无效检查。
    if (isBitmapBitSet(table.vpnBitmap, start)) continue;
    // 内层逐页验证后续 count-1 页均空闲，保证独占组物理离散但虚拟字节流连续。
    let ok = true;
    for (let k = 1; k < count; k += 1) {
      if (isBitmapBitSet(table.vpnBitmap, start + k)) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const vpnBase = table.vpnMin + start;
    // 位图位为 0 即代表未占用；正向表键唯一由 setPageMapping 保证
    for (let k = 0; k < count; k += 1) setBitmapBit(table.vpnBitmap, start + k, true);
    return vpnBase;
  }
  // 整段号段无足够连续空洞时返回 null，由上层执行物理片回滚避免泄漏。
  return null;
}

/** 归还连续 vpn 段位图占用（幂等清零）。 */
export function releaseVpnSegment(table: MappingTable, vpnBase: number, count: number): void {
  // 将绝对 vpn 换算为相对位图下标；负起点说明传入号段不属于本表，安全忽略。
  const start = vpnBase - table.vpnMin;
  if (start < 0) return;
  // 清零操作本身幂等，重复解绑不会把已重新分配出去的位误置 1（调用方保证先解 PTE 再归还）。
  for (let k = 0; k < count; k += 1) {
    setBitmapBit(table.vpnBitmap, start + k, false);
  }
}

// 建立映射原子写入三处账本：正向 PTE、反向反查、位图置位；PTE 只含标准四字段，不塞页内偏移。
export function setPageMapping(table: MappingTable, vpn: number, pfn: number, refCount: number, zoneTag: ZoneId): PageTableEntry {
  const entry: PageTableEntry = { vpn, pfn, refCount, zoneTag };
  table.pageTable.set(vpn, entry);
  table.pfnToVpn.set(pfn, vpn);
  setBitmapBit(table.vpnBitmap, vpn - table.vpnMin, true);
  return entry;
}

/** 标准 MMU 地址翻译：只读 PTE.pfn 与 VA 低 12 位偏移。 */
export function translateVirtualAddress(table: MappingTable, vaddr: number): number | null {
  // 用 Math.floor 而非位移截取页号，避免大整数被截成 32 位有符号数。
  const vpn = Math.floor(vaddr / PAGE_SIZE);
  const offset = vaddr % PAGE_SIZE;
  const pte = table.pageTable.get(vpn);
  // 页表项不存在代表未映射虚拟页，返回 null 而非拼出伪物理地址。
  if (!pte) return null;
  // 严格按 PA = pfn*4096 + (VA%4096) 计算；页内槽偏移天然包含在 VA 余数中，无需 PTE 存偏移。
  return pte.pfn * PAGE_SIZE + offset;
}

/** 统计位图前 capacity 位中置 1 的位数（用于 deep 自检位图与页表大小核对）。 */
export function countBitmapBits(bitmap: Uint32Array, capacity: number): number {
  let count = 0;
  const fullWords = Math.floor(capacity / 32);
  for (let w = 0; w < fullWords; w += 1) {
    let v = bitmap[w] ?? 0;
    if (v === 0) continue;
    // SWAR 并行人口计数：三行位运算在常数时间内数出一个 32 位字中 1 的个数，避免逐位循环拖慢 deep 自检。
    v = v - ((v >>> 1) & 0x55555555);
    v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
    count += (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
  }
  // 末尾不足 32 位的残余部分逐位核对，防止容量非 32 倍数时把填充位算入。
  const rem = capacity - fullWords * 32;
  if (rem > 0) {
    const word = bitmap[fullWords] ?? 0;
    for (let b = 0; b < rem; b += 1) {
      if (((word >>> b) & 1) !== 0) count += 1;
    }
  }
  return count;
}
