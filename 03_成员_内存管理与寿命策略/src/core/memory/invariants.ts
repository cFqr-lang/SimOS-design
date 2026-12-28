/**
 * 内存不变量自检器（设计 §4.2 I1~I4、I1-G3/I2-G3、字节守恒恒等式）。
 * fast 做 O(K + Slab页数) 增量计数与局部账本核对；deep 做全量页表/区间/反向索引/字节守恒校验。
 */
// 仅导入类型与页表工具函数：自检器只读外部账本并返回错误文本数组，绝不修改被检对象状态。
import type {
  BlockRecord, PageTableEntry, ProcessPageTableHandle, SlabPageInfo, ZoneId,
} from '../../../../01_组长_架构与内核/src/core/types';
import type { PoolMode } from './pool';
import {
  countBitmapBits, isBitmapBitSet, PRIVATE_VPN_MAX, PRIVATE_VPN_MIN, type MappingTable,
} from './pagetable';
import { findZoneIndex, type ZoneRuntime } from './zone';

// 自检上下文集中声明所有需交叉核对的账本引用与只读查询函数，避免自检器直接 import 管理器形成循环依赖。
export interface InvariantContext {
  // 物理总片数 M（默认 4096），所有计数守恒与字节守恒的基准。
  totalFrames: number;
  // 当前池模式决定采用哪套守恒分支（分区 I1~I3、G3 配额 I1-G3、全局 owner=-2 守恒）。
  poolMode: PoolMode;
  // 物理片整数归属数组。
  owner: Int16Array;
  // 公共空闲片集合 FreePool。
  freeFrames: Set<number>;
  // 寿命区运行时账本数组。
  zones: readonly ZoneRuntime[];
  // G3 栈借用来源区记录表。
  infraOriginZone: Int16Array;
  // 非空 Slab 页主表。
  slabPages: Map<number, SlabPageInfo>;
  // 全部历史块记录表（含已释放块，用于核对 freed 状态清零）。
  blocks: Map<number, BlockRecord>;
  // 当前未释放块号索引集合。
  aliveBlockIds: Set<number>;
  // 持有者标签 -> 块号集合 的正向分桶索引，与块内 handleHolders 互逆。
  holderBlocks: Map<string, Set<number>>;
  // 处于 DMA 延迟回收等待中的块号集合。
  deferredBlockIds: Set<number>;
  // 活跃且非延迟的栈块索引集合。
  stackBlockIds: Set<number>;
  // 全局内核页表统一视图。
  kernelMappingTable: MappingTable;
  // 全局共享页表统一视图。
  sharedMappingTable: MappingTable;
  // 各进程私有页表句柄表（含僵尸或已销毁标记）。
  pageTables: ReadonlyMap<number, ProcessPageTableHandle>;
  // O(1) 获取 GLOBAL 模式下 owner=-2 片数的回调。
  getGlobalOwnedCount(): number;
  // 获取指定 G3 区固定配额的回调。
  getG3Quota(zIdx: number): number;
  // O(1) 查询私有空闲标记。
  isPrivateFreeFrame(pfn: number): boolean;
  // O(1) 查询基础设施借用标记。
  isInfraFrame(pfn: number): boolean;
}

// 纯数字字符串判定（仅允许 ASCII '0'..'9'），防止 parseInt 把带杂字符的标签误判为合法数字。
function isDigits(s: string): boolean {
  if (s.length === 0) return false;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

/** 四类合法持有标签校验：执行流标签、QUEUE: 标签、两个 KERNEL: 标签。 */
export function isValidHolderTag(tag: string): boolean {
  // 内核专用两个固定标签：内核锚点持有、DMA 延迟回收代管。
  if (tag === 'KERNEL:ANCHOR' || tag === 'KERNEL:DEFERRED_RECLAIM') return true;
  // 队列标签要求 'QUEUE:' 后至少有一个非空队列名字符。
  if (tag.startsWith('QUEUE:')) return tag.length > 6;
  // 执行流标签格式为 pid:kseId 或 pid:u<utid>，冒号前 PID 必须非空纯数字。
  const colon = tag.indexOf(':');
  if (colon <= 0) return false;
  const pidPart = tag.slice(0, colon);
  const rest = tag.slice(colon + 1);
  if (!isDigits(pidPart)) return false;
  // 带 u 前缀表示用户级线程 utid，去掉 u 后仍须纯数字；否则视为 KSE 编号纯数字。
  if (rest.startsWith('u')) return isDigits(rest.slice(1));
  return isDigits(rest);
}

// 业务用户块内部判定与对外导出函数同口径：排除内核缓冲、内核栈及用户/内核栈通道。
function isBusinessUserBlock(b: BlockRecord): boolean {
  return b.channel === 'BUSINESS' && !b.isKernelOwned && !b.isKernelStack;
}

// 把进程页表句柄包装成私有号段 [1, 399999] 的统一视图，复用页表核对逻辑而不新建 Map。
function privateViewOfHandle(handle: ProcessPageTableHandle): MappingTable {
  return {
    pageTable: handle.pageTable,
    pfnToVpn: handle.pfnToVpn,
    vpnBitmap: handle.vpnBitmap,
    vpnMin: PRIVATE_VPN_MIN,
    vpnMax: PRIVATE_VPN_MAX,
  };
}

// 命名映射表包装：key 用于与块/页归属键比对，label 用于输出可读错误定位信息。
interface NamedTable {
  key: string;
  label: string;
  table: MappingTable;
  handle?: ProcessPageTableHandle;
}

// 按 Slab 页类别定位它“应该”所在的映射表：共享页查全局共享表，内核页查内核表，私有页查 ownerPid 私有表。
function tableForPage(ctx: InvariantContext, page: SlabPageInfo): NamedTable | null {
  if (page.pageKind === 'USER_SHARED') {
    return { key: 'SHARED', label: 'KERNEL_SHARED', table: ctx.sharedMappingTable };
  }
  if (page.pageKind === 'KERNEL') {
    return { key: 'KERNEL', label: 'KERNEL', table: ctx.kernelMappingTable };
  }
  // 私有页若找不到进程页表句柄返回 null，交由调用方记为“缺少进程页表句柄”错误。
  const handle = ctx.pageTables.get(page.ownerPid);
  if (!handle) return null;
  return { key: 'P:' + page.ownerPid, label: 'PROCESS:' + page.ownerPid, table: privateViewOfHandle(handle), handle };
}

// 按块声明的 mappingScope 生成所属映射表键，用于核对“块是否建在声明的那张表里”。
function tableKeyForBlock(b: BlockRecord): string {
  if (b.mappingScope === 'KERNEL_SHARED') return 'SHARED';
  if (b.mappingScope === 'KERNEL') return 'KERNEL';
  return 'P:' + b.ownerPidForMapping;
}

// fast 自检函数：只做 O(K + Slab页数) 量级的轻量核对，供高频路径调用而不显著拖慢跑批速度。
function runFastChecks(ctx: InvariantContext, errors: string[]): void {
  const { poolMode, zones, slabPages, owner } = ctx;
  if (poolMode === 'LIFETIME_ZONES') {
    // 零预留分区 I1 计数守恒：公共 FreePool 片数 + 各区非空 ownedPfns 之和恒等于物理总片数（默认 4096）。
    let ownedSum = 0;
    for (const z of zones) ownedSum += z.ownedPfns.size;
    if (ctx.freeFrames.size + ownedSum !== ctx.totalFrames) {
      errors.push(`I1 失败：FreePool(${ctx.freeFrames.size}) + 各区 ownedPfns(${ownedSum}) != ${ctx.totalFrames}`);
    }
  } else if (poolMode === 'GLOBAL') {
    // 全局混放守恒：占用片不属任何寿命区而统一标 owner=-2，用增量计数 globalOwnedCount 与 FreePool 相加核对。
    if (ctx.freeFrames.size + ctx.getGlobalOwnedCount() !== ctx.totalFrames) {
      errors.push(`GLOBAL 守恒失败：FreePool(${ctx.freeFrames.size}) + owner=-2(${ctx.getGlobalOwnedCount()}) != ${ctx.totalFrames}`);
    }
  } else {
    // G3 固定配额：公共 FreePool 恒为 0；每区私有空闲 + 非空归属 + 基础设施借用三集合基数之和恒等于该区配额。
    if (ctx.freeFrames.size !== 0) errors.push(`G3 公共 FreePool 必须恒为 0，当前 ${ctx.freeFrames.size}`);
    for (let z = 0; z < zones.length; z += 1) {
      const zone = zones[z]!;
      const total = zone.privateFreePfns.size + zone.ownedPfns.size + zone.infrastructureInUsePfns.size;
      if (total !== ctx.getG3Quota(z)) {
        errors.push(`I1-G3 配额不守恒：区 ${zone.cfg.id} 三集合和 ${total} != 配额 ${ctx.getG3Quota(z)}`);
      }
    }
  }

  // fast 保持轻量 O(页数)：只核对页级标量、归属与 O(1) PTE refCount 一致性；槽数组逐项精确核对放 deep
  for (const page of slabPages.values()) {
    // 页在主表中即必须非空（liveSlots >= 1），体现 I2 零私囤/空页立即回收铁律；同时不得超过总槽数。
    if (page.liveSlots < 1 || page.liveSlots > page.totalSlots) errors.push(`Slab 页 ${page.pfn} liveSlots=${page.liveSlots} 越界`);
    // 页级钉住槽计数必须落在 [0, liveSlots] 区间内。
    if (page.pinnedSlotCount < 0 || page.pinnedSlotCount > page.liveSlots) errors.push(`Slab 页 ${page.pfn} pinnedSlotCount 非法`);
    // 非空页绝不可同时出现在公共或私有空闲池中（占用与空闲互斥）。
    if (ctx.freeFrames.has(page.pfn)) errors.push(`Slab 页 ${page.pfn} 同时存在于 FreePool`);
    if (poolMode === 'G3_QUOTA' && ctx.isPrivateFreeFrame(page.pfn)) errors.push(`Slab 页 ${page.pfn} 同时存在于私有空闲池`);
    if (poolMode === 'GLOBAL') {
      if (owner[page.pfn] !== -2) errors.push(`GLOBAL Slab 页 ${page.pfn} owner=${owner[page.pfn]} 应为 -2`);
    } else {
      // 分区/G3：owner 整数下标、ownerZone 字符串 ID 与所在区 ownedPfns 三处必须互相吻合。
      const zIdx = findZoneIndex(zones, page.ownerZone);
      if (zIdx < 0 || owner[page.pfn] !== zIdx || !zones[zIdx]!.ownedPfns.has(page.pfn)) {
        errors.push(`Slab 页 ${page.pfn} 的 owner/ownedPfns/ownerZone 不一致`);
      }
    }
    const named = tableForPage(ctx, page);
    if (!named) {
      errors.push(`Slab 页 ${page.pfn} 缺少进程页表句柄`);
      continue;
    }
    // 通过反查表 O(1) 找到 vpn 再查 PTE，核对 PTE 存在、反向 pfn 一致且 PTE.refCount 等于页内活槽数（I4-③）。
    const vpn = named.table.pfnToVpn.get(page.pfn);
    const pte = vpn === undefined ? undefined : named.table.pageTable.get(vpn);
    if (!pte || vpn === undefined || pte.pfn !== page.pfn || pte.refCount !== page.liveSlots) {
      errors.push(`Slab 页 ${page.pfn} PTE/refCount(${pte?.refCount}) 与 liveSlots(${page.liveSlots}) 不一致`);
    }
  }

  // 反向持有者桶成员总数应等于未释放块数（每个存活块恰有 1 个持有标签的计数推论），快速发现孤儿桶或漏登记。
  let holderSum = 0;
  for (const set of ctx.holderBlocks.values()) holderSum += set.size;
  if (holderSum !== ctx.aliveBlockIds.size) {
    errors.push(`holderBlocks 桶成员总数 ${holderSum} != 未释放块数 ${ctx.aliveBlockIds.size}`);
  }
}

// 自检主入口：始终先跑 fast 检查；mode 为 fast 立即返回，deep 继续做全量 O(物理片+块+映射) 深度交叉核对。
export function verifyMemoryInvariants(ctx: InvariantContext, mode: 'fast' | 'deep'): string[] {
  const errors: string[] = [];
  runFastChecks(ctx, errors);
  if (mode === 'fast') return errors;

  const { totalFrames, poolMode, zones, slabPages, blocks, owner } = ctx;

  // 1. 存活块基础字段、句柄持有者、栈属性、Frame-Group 物理片账本
  const groupFrameOwner = new Int32Array(totalFrames); // pfn -> 存活 Frame-Group blockId（0 表示无）
  const bucketsByTable = new Map<string, BlockRecord[]>();
  for (const bid of ctx.aliveBlockIds) {
    const b = blocks.get(bid);
    if (!b) {
      errors.push(`存活索引 blockId=${bid} 在 blocks 中不存在`);
      continue;
    }
    if (b.freed) errors.push(`存活索引包含已释放块 ${bid}`);
    // 句柄引用铁律：存活块 refCount 严格等于 handleHolders.size 且恒为 1（区别于页级 PTE.refCount）。
    if (b.handleHolders.size !== 1 || b.refCount !== 1) {
      errors.push(`存活块 ${bid} 句柄计数非法 holders=${b.handleHolders.size} refCount=${b.refCount}`);
    }
    if (!Number.isInteger(b.dmaPinCount) || b.dmaPinCount < 0) errors.push(`块 ${bid} dmaPinCount=${b.dmaPinCount} 非法`);
    // pendingExitReclaim 是 DMA 钉住期间发起释放的延迟标记，若解钉计数已归 0 则不应仍处于待回收态。
    if (b.pendingExitReclaim && b.dmaPinCount <= 0) errors.push(`块 ${bid} pendingExitReclaim=true 但 dmaPinCount=0`);
    if (b.channel === 'KERNEL_BUFFER' || (b.isKernelOwned && !b.isKernelStack)) {
      const tag = b.handleHolders.values().next().value as string | undefined;
      if (!tag || !tag.startsWith('KERNEL:')) errors.push(`内核锚点块 ${bid} 持有标签不是 KERNEL: 前缀：${tag ?? '无'}`);
    }
    // 内核栈三重属性必须一致：通道 KERNEL_STACK、内核所有 isKernelOwned、映射在内核页表 KERNEL。
    if (b.isKernelStack && (b.channel !== 'KERNEL_STACK' || !b.isKernelOwned || b.mappingScope !== 'KERNEL')) {
      errors.push(`内核栈块 ${bid} 通道/映射属性不一致`);
    }
    if (b.isSlabSlot) {
      // Slab 槽块与其所在页 slotBlocks[slotIndex] 必须双向互指。
      const page = slabPages.get(b.pfns[0] ?? -1);
      if (!page || page.slotBlocks[b.slotIndex] !== bid) errors.push(`Slab 槽块 ${bid} 与页槽数组反向不一致`);
    } else {
      // 独占整片组：物理片数等于连续虚拟页数，且虚拟起始地址必须页对齐（vaddr === vpnBase*4096）。
      if (b.vpnCount !== b.pfns.length || b.vaddr !== b.vpnBase * 4096) {
        errors.push(`独占组块 ${bid} vpnCount/vpnBase/vaddr 不一致`);
      }
      for (const pfn of b.pfns) {
        if (pfn < 0 || pfn >= totalFrames) {
          errors.push(`块 ${bid} 物理片 ${pfn} 越界`);
          continue;
        }
        // 一个物理片最多归属一个独占块；用 groupFrameOwner 记录归属，供后续核对不与 Slab 页重叠。
        if (groupFrameOwner[pfn] !== 0) errors.push(`物理片 ${pfn} 被多个存活独占块占用`);
        groupFrameOwner[pfn] = bid;
        if (ctx.freeFrames.has(pfn)) errors.push(`存活独占块 ${bid} 的物理片 ${pfn} 仍在 FreePool`);
        if (poolMode === 'G3_QUOTA' && ctx.isPrivateFreeFrame(pfn)) errors.push(`存活独占块 ${bid} 的物理片 ${pfn} 仍在私有空闲池`);
      }
    }
    // 按块所属映射表键分桶存活块，供第 6 步逐表核对虚拟区间不重叠与页表完整性。
    const key = tableKeyForBlock(b);
    const list = bucketsByTable.get(key);
    if (list) list.push(b);
    else bucketsByTable.set(key, [b]);
  }

  // 已释放历史块必须彻底清空持有集合、句柄引用计数与延迟标记，确保再次释放不会误减账本。
  for (const b of blocks.values()) {
    if (!b.freed) continue;
    if (b.handleHolders.size !== 0 || b.refCount !== 0 || b.pendingExitReclaim) {
      errors.push(`已释放块 ${b.blockId} 持有/延迟状态未清零`);
    }
  }

  // 2. holderBlocks 反向索引与 handleHolders 完全互逆
  const indexedTag = new Map<number, string>();
  for (const [tag, set] of ctx.holderBlocks) {
    // 桶键本身必须是四类合法标签之一，防止脏标签污染按前缀做的退出清理逻辑。
    if (!isValidHolderTag(tag)) errors.push(`非法持有者标签进入索引：${tag}`);
    for (const bid of set) {
      // 一个块全局只有一个当前持有者，因此最多出现在一个 holderBlocks 桶里。
      if (indexedTag.has(bid)) errors.push(`blockId ${bid} 同时出现在多个 holderBlocks 桶`);
      indexedTag.set(bid, tag);
      const b = blocks.get(bid);
      if (!b || b.freed || !b.handleHolders.has(tag)) errors.push(`holderBlocks 桶 ${tag} 中块 ${bid} 状态不符`);
    }
  }
  for (const bid of ctx.aliveBlockIds) {
    const b = blocks.get(bid);
    if (!b || b.freed) continue;
    // 反向验证：块内 handleHolders 的唯一标签必须与 holderBlocks 反查到的桶键一致，且通过合法性校验。
    const soleTag = b.handleHolders.values().next().value as string | undefined;
    if (!soleTag || indexedTag.get(bid) !== soleTag) errors.push(`块 ${bid} 在 holderBlocks 中的归属与 handleHolders 不互逆`);
    if (soleTag && !isValidHolderTag(soleTag)) errors.push(`块 ${bid} 持有标签不属于四类之一：${soleTag}`);
    // 延迟回收标记与 KERNEL:DEFERRED_RECLAIM 持有标签必须双向等价（同为真或同为假）。
    if (b.pendingExitReclaim && soleTag !== 'KERNEL:DEFERRED_RECLAIM') errors.push(`延迟块 ${bid} 持有者不是 KERNEL:DEFERRED_RECLAIM`);
    if (soleTag === 'KERNEL:DEFERRED_RECLAIM' && !b.pendingExitReclaim) errors.push(`块 ${bid} 为延迟标签但 pendingExitReclaim 未置位`);
  }

  // 3. 延迟回收集合与私有页表计数/僵尸/销毁状态一致性
  const expectedDeferredByPid = new Map<number, number>();
  for (const bid of ctx.deferredBlockIds) {
    const b = blocks.get(bid);
    if (!b || b.freed || !b.pendingExitReclaim) {
      errors.push(`deferredBlockIds 中块 ${bid} 非延迟状态`);
      continue;
    }
    // 只有映射在进程私有表（PROCESS）的延迟块才计入该进程句柄的 deferredMappingCount。
    if (b.mappingScope === 'PROCESS') expectedDeferredByPid.set(b.ownerPidForMapping, (expectedDeferredByPid.get(b.ownerPidForMapping) ?? 0) + 1);
  }
  // 反方向核对：所有置了 pendingExitReclaim 的存活块都必须登记在 deferredBlockIds 集合里，保证集合无遗漏。
  for (const bid of ctx.aliveBlockIds) {
    const b = blocks.get(bid);
    if (b && !b.freed && b.pendingExitReclaim && !ctx.deferredBlockIds.has(bid)) errors.push(`延迟块 ${bid} 未登记在 deferredBlockIds`);
  }
  for (const [pid, handle] of ctx.pageTables) {
    // 进程页表延迟映射计数（全系统唯一存储处）必须等于按延迟块重算的期望值，不能多也不能少。
    const expected = expectedDeferredByPid.get(pid) ?? 0;
    if (handle.deferredMappingCount !== expected) errors.push(`PID ${pid} deferredMappingCount=${handle.deferredMappingCount} 应为 ${expected}`);
    if (handle.isDestroyed) {
      // 已销毁页表必须完全清空且不再承载任何存活私有块；若仍有映射残留说明销毁时序错误。
      if (handle.pageTable.size !== 0 || handle.pfnToVpn.size !== 0 || handle.deferredMappingCount !== 0) errors.push(`PID ${pid} 已销毁页表非空`);
      if ((bucketsByTable.get('P:' + pid)?.length ?? 0) > 0) errors.push(`PID ${pid} 页表已销毁但仍有存活私有映射块`);
    }
  }

  // 4. Slab 页纯度与页级属性
  for (const page of slabPages.values()) {
    // 槽数乘槽宽必须恰为 4096，保证整页无零碎外空间且页内偏移不越页界。
    if (page.totalSlots * page.slotSize !== 4096) errors.push(`Slab 页 ${page.pfn} slotSize*totalSlots != 4096`);
    // 私有页 ownerPid 必须 >=0 且 isSharedPage=false；共享页 ownerPid 固定 -1 且 isSharedPage=true。
    if (page.pageKind === 'USER_PRIVATE' && (page.isSharedPage || page.ownerPid < 0)) errors.push(`私有 Slab 页 ${page.pfn} 纯度标记错误`);
    if (page.pageKind === 'USER_SHARED' && (!page.isSharedPage || page.ownerPid !== -1)) errors.push(`共享 Slab 页 ${page.pfn} ownerPid 必须为 -1`);
    // 同一物理片不能既是多槽 Slab 页又是某独占组的整页。
    if (groupFrameOwner[page.pfn] !== 0) errors.push(`物理片 ${page.pfn} 同时作为 Slab 页与独占组页使用`);
    if (poolMode === 'G3_QUOTA' && ctx.isInfraFrame(page.pfn)) errors.push(`Slab 页 ${page.pfn} 占用基础设施借用片`);

    let pinnedActual = 0;
    let nonZeroSlots = 0;
    for (let s = 0; s < page.slotBlocks.length; s += 1) {
      const bid = page.slotBlocks[s] ?? 0;
      if (bid === 0) continue;
      nonZeroSlots += 1;
      const b = blocks.get(bid);
      // 逐槽反向核对块存在、未释放、标记为 Slab 槽且记录的槽号与物理片号与本槽位一致。
      if (!b || b.freed || !b.isSlabSlot || b.slotIndex !== s || b.pfns[0] !== page.pfn) {
        errors.push(`页 ${page.pfn} 槽 ${s} 块反向映射不一致`);
        continue;
      }
      // 页级 pinnedSlotCount 的真实来源就是各槽块 dmaPinCount > 0 的槽数累加。
      if (b.dmaPinCount > 0) pinnedActual += 1;
      if (b.isShared !== page.isSharedPage || b.slotSize !== page.slotSize) errors.push(`页 ${page.pfn} 槽 ${s} 块类型与页不一致`);
      if (page.pageKind === 'USER_PRIVATE') {
        // 私有页纯度：页内每个槽块都必须属于同一 ownerPid、走 PROCESS 映射且非内核自有。
        if (b.ownerPidForMapping !== page.ownerPid || b.mappingScope !== 'PROCESS' || b.isKernelOwned) {
          errors.push(`私有页 ${page.pfn} 混入非本进程私有块 ${bid}`);
        }
      } else if (page.pageKind === 'USER_SHARED' && b.mappingScope !== 'KERNEL_SHARED') {
        errors.push(`共享页 ${page.pfn} 块 ${bid} 映射域不是 KERNEL_SHARED`);
      }
    }
    // 页级标量 liveSlots 与 pinnedSlotCount 必须分别等于逐槽实数的非零槽数与钉住槽数。
    if (nonZeroSlots !== page.liveSlots) errors.push(`页 ${page.pfn} liveSlots=${page.liveSlots} 与非零槽 ${nonZeroSlots} 不符`);
    if (pinnedActual !== page.pinnedSlotCount) errors.push(`页 ${page.pfn} 深度核对 pinnedSlotCount 不符`);
  }

  // 5. 物理片池全量不变量（I1/I2/I3、I1-G3/I2-G3、owner=-2 通用守恒）
  // frameLiveObjects[pfn] 表示该物理片上存活对象数：Slab 页记 liveSlots，独占块每片记 1。
  const frameLiveObjects = new Int32Array(totalFrames);
  for (const page of slabPages.values()) frameLiveObjects[page.pfn] = page.liveSlots;
  for (let pfn = 0; pfn < totalFrames; pfn += 1) {
    if (groupFrameOwner[pfn] !== 0) frameLiveObjects[pfn] = (frameLiveObjects[pfn] ?? 0) + 1;
  }

  // 每个区 ownedPfns 里的物理片都必须在 owner 数组中标记为本区下标。
  for (let z = 0; z < zones.length; z += 1) {
    for (const pfn of zones[z]!.ownedPfns) if (owner[pfn] !== z) errors.push(`区 ${zones[z]!.cfg.id} ownedPfns 中 ${pfn} owner=${owner[pfn]} 不符`);
  }

  for (let pfn = 0; pfn < totalFrames; pfn += 1) {
    const o = owner[pfn] ?? -99;
    const inFree = ctx.freeFrames.has(pfn);
    if (poolMode === 'LIFETIME_ZONES') {
      // I3 归属唯一互斥：在 FreePool 当且仅当 owner=-1；分区模式绝不允许出现 -2。
      if (inFree !== (o === -1)) errors.push(`I3 失败：pfn ${pfn} FreePool 归属与 owner=${o} 矛盾`);
      if (o === -2) errors.push(`分区模式 owner 出现 -2（pfn ${pfn}）`);
      if (!inFree) {
        // 占用片必须登记在 owner 对应区的 ownedPfns 内，且 I2 要求其上存活对象数 >= 1（不允许空页私囤）。
        if (o < 0 || o >= zones.length || !zones[o]!.ownedPfns.has(pfn)) errors.push(`pfn ${pfn} 不在 owner=${o} 对应区的 ownedPfns 中`);
        else if (frameLiveObjects[pfn]! < 1) errors.push(`I2 失败：非空归属片 ${pfn} 存活对象数为 ${frameLiveObjects[pfn]}`);
      } else if (frameLiveObjects[pfn]! !== 0) {
        // 空闲片绝不可残留存活对象，否则就是物理片泄漏或提前回收。
        errors.push(`FreePool 空闲片 ${pfn} 仍关联存活对象`);
      }
    } else if (poolMode === 'GLOBAL') {
      // GLOBAL 模式：空闲片 owner=-1，占用片 owner=-2，且每个占用片至少承载 1 个存活对象。
      if (inFree !== (o === -1)) errors.push(`GLOBAL pfn ${pfn} FreePool 与 owner 不一致`);
      if (!inFree && o !== -2) errors.push(`GLOBAL 占用片 ${pfn} owner 应为 -2 实际 ${o}`);
      if (!inFree && frameLiveObjects[pfn]! < 1) errors.push(`GLOBAL 占用片 ${pfn} 无存活对象（泄漏）`);
    } else {
      // G3 模式：公共 FreePool 恒空，owner 必须为本区合法下标。
      if (inFree) errors.push(`G3 空闲片 ${pfn} 出现在公共 FreePool`);
      if (o < 0 || o >= zones.length) {
        errors.push(`G3 owner[${pfn}]=${o} 越界`);
        continue;
      }
      const zone = zones[o]!;
      const inPriv = zone.privateFreePfns.has(pfn);
      const inOwned = zone.ownedPfns.has(pfn);
      const inInfra = zone.infrastructureInUsePfns.has(pfn);
      // I1-G3 三集合两两互斥且并集全覆盖：每个物理片在本区三集合中命中次数必须恰好为 1。
      const hits = (inPriv ? 1 : 0) + (inOwned ? 1 : 0) + (inInfra ? 1 : 0);
      if (hits !== 1) errors.push(`I1-G3 失败：pfn ${pfn} 在本区三集合出现次数=${hits}（应互斥且并集全覆盖）`);
      if (inPriv) {
        if (!ctx.isPrivateFreeFrame(pfn)) errors.push(`pfn ${pfn} inPrivateFree 标记与 privateFreePfns 不一致`);
        if (frameLiveObjects[pfn]! !== 0) errors.push(`G3 私有空闲片 ${pfn} 上仍有存活对象`);
      } else if (ctx.isPrivateFreeFrame(pfn)) {
        errors.push(`pfn ${pfn} inPrivateFree 标记误置`);
      }
      if (inInfra) {
        // 基础设施借用片：infraOriginZone 必须等于当前 owner 区号，且恰由 1 个栈块独占占用。
        if (ctx.infraOriginZone[pfn] !== o || !ctx.isInfraFrame(pfn)) errors.push(`栈借用片 ${pfn} infraOriginZone=${ctx.infraOriginZone[pfn]} 与区 ${o} 不符`);
        if (frameLiveObjects[pfn] !== 1) errors.push(`栈借用片 ${pfn} 不是恰好 1 个存活栈页`);
        const bid = groupFrameOwner[pfn] ?? 0;
        const b = bid ? blocks.get(bid) : undefined;
        if (!b || (b.channel !== 'KERNEL_STACK' && b.channel !== 'USER_STACK')) errors.push(`基础设施片 ${pfn} 被非栈块占用`);
      } else {
        // 非借用片来源标记必须已复位为 -1，且 O(1) 标记位为 0。
        if (ctx.infraOriginZone[pfn] !== -1 || ctx.isInfraFrame(pfn)) errors.push(`非借用片 ${pfn} infraOriginZone/标记未复位`);
      }
      // I2-G3：ownedPfns 只收非空业务/内核页，且不与基础设施借用集合重叠。
      if (inOwned && (frameLiveObjects[pfn]! < 1 || inInfra)) errors.push(`I2-G3 失败：区 ownedPfns 片 ${pfn} 非非空业务/内核页`);
    }
  }
  // 跨模式专属集合隔离检查：GLOBAL 不写 ownedPfns；非 G3 不保留基础设施借用集合。
  for (let z = 0; z < zones.length; z += 1) {
    if (poolMode === 'GLOBAL' && zones[z]!.ownedPfns.size !== 0) errors.push('GLOBAL 模式不应写入任何 ownedPfns');
    if (poolMode !== 'G3_QUOTA' && zones[z]!.infrastructureInUsePfns.size !== 0) errors.push('非 G3 模式 infrastructureInUsePfns 应为空');
  }

  // 6. 三张映射表 I4-①②③④：区间无重叠、标准 MMU 翻译、refCount、无跨表别名、位图一致
  // 汇总全局内核表、全局共享表及全部进程私有表（含僵尸保留表，因其页表仍可能存在延迟映射）。
  const namedTables: NamedTable[] = [
    { key: 'KERNEL', label: 'KERNEL', table: ctx.kernelMappingTable },
    { key: 'SHARED', label: 'KERNEL_SHARED', table: ctx.sharedMappingTable },
  ];
  for (const [pid, handle] of ctx.pageTables) {
    namedTables.push({ key: 'P:' + pid, label: 'PROCESS:' + pid, table: privateViewOfHandle(handle), handle });
  }

  // 跨全部映射表共享的已映射 PFN 集合：用于 I4-④ 证明一个物理片在整个系统里最多被一个 vpn 映射。
  const pfnMappedGlobal = new Set<number>();
  for (const nt of namedTables) {
    const { table } = nt;
    const blocksInTable = bucketsByTable.get(nt.key) ?? [];

    // 虚拟字节区间两两不相交（排序相邻检查）
    const virtIntervals = blocksInTable
      .map((b) => ({ start: b.vaddr, end: b.vaddr + b.sizeBytes, id: b.blockId }))
      .sort((a, b) => (a.start - b.start) || (a.id - b.id));
    // 区间按左端点排序后只需检查相邻对：若前区间右端点大于后区间左端点即发生重叠（I4-② 虚拟侧）。
    for (let i = 1; i < virtIntervals.length; i += 1) {
      if (virtIntervals[i - 1]!.end > virtIntervals[i]!.start) {
        errors.push(`${nt.label} 虚拟区间重叠：块 ${virtIntervals[i - 1]!.id} 与 ${virtIntervals[i]!.id}`);
      }
    }

    // 每块页表映射、vpn 范围与物理有效字节区间收集
    const physIntervals: Array<{ start: number; end: number; id: number }> = [];
    for (const b of blocksInTable) {
      // vpnBase 必须与 vaddr 推导一致；vpnCount 必须覆盖含页内偏移在内的全部有效字节跨度。
      if (b.vpnBase !== Math.floor(b.vaddr / 4096)) errors.push(`块 ${b.blockId} vpnBase 与 vaddr 不一致`);
      const expectedVpnCount = Math.max(1, Math.ceil(((b.vaddr % 4096) + b.sizeBytes) / 4096));
      if (b.vpnCount !== expectedVpnCount) errors.push(`块 ${b.blockId} vpnCount=${b.vpnCount} 应为 ${expectedVpnCount}`);
      if (b.vaddr % 4096 + b.sizeBytes > b.vpnCount * 4096) errors.push(`块 ${b.blockId} 字节跨度超出 vpnCount`);

      if (b.isSlabSlot) {
        const page = slabPages.get(b.pfns[0] ?? -1);
        if (!page) continue;
        // 槽块页内偏移必须精确等于 slotIndex*slotSize，且末端不超出 4096 页边界。
        if (b.vaddr % 4096 !== b.slotIndex * b.slotSize || b.vaddr % 4096 + b.sizeBytes > 4096) {
          errors.push(`槽块 ${b.blockId} 页内偏移或大小非法`);
        }
        const pte = table.pageTable.get(b.vpnBase);
        if (!pte || pte.pfn !== b.pfns[0]) errors.push(`槽块 ${b.blockId} 在 ${nt.label} 的 PTE 不存在或 pfn 错误`);
        // 槽块物理有效区间只算它自己占用的那小段字节，同页其它槽的物理区间由各自块独立登记。
        physIntervals.push({ start: b.pfns[0]! * 4096 + b.vaddr % 4096, end: b.pfns[0]! * 4096 + b.vaddr % 4096 + b.sizeBytes, id: b.blockId });
      } else {
        for (let i = 0; i < b.pfns.length; i += 1) {
          const vpn = b.vpnBase + i;
          const pte = table.pageTable.get(vpn);
          if (!pte || pte.pfn !== b.pfns[i]) errors.push(`独占块 ${b.blockId} 第 ${i} 片 PTE 缺失或 pfn 不符`);
          // 尾片只计算实际用到的有效字节长度，页尾未用部分属于 bigTailWasteBytes 而非有效负载区间。
          const validLen = Math.max(0, Math.min(4096, b.sizeBytes - i * 4096));
          if (validLen > 0) physIntervals.push({ start: b.pfns[i]! * 4096, end: b.pfns[i]! * 4096 + validLen, id: b.blockId });
        }
      }

      // I4-① 标准 MMU 翻译逐页段端点核对
      for (let i = 0; i < b.vpnCount; i += 1) {
        const vpn = b.vpnBase + i;
        if (vpn < nt.table.vpnMin || vpn > nt.table.vpnMax) errors.push(`块 ${b.blockId} vpn=${vpn} 超出号段 [${nt.table.vpnMin}, ${nt.table.vpnMax}]`);
        const pte = table.pageTable.get(vpn);
        if (!pte) continue;
        // 计算本块在该 vpn 页内覆盖的虚拟地址闭开区间 [vaLo, vaHi)。
        const vaLo = Math.max(b.vaddr, vpn * 4096);
        const vaHi = Math.min(b.vaddr + b.sizeBytes, (vpn + 1) * 4096);
        if (vaHi <= vaLo) continue;
        // 用 MMU 公式把区间首尾两端（含头不含尾故右端取 vaHi-1）翻译成物理地址。
        const paLo = pte.pfn * 4096 + (vaLo % 4096);
        const paHi = pte.pfn * 4096 + ((vaHi - 1) % 4096);
        let inRange = false;
        if (b.isSlabSlot) {
          // 槽块只映射到单个 pfn：其物理有效区间是该 pfn 页内以槽偏移为起点的 sizeBytes 长度。
          const base = b.pfns[0]! * 4096 + (b.vaddr % 4096);
          inRange = paLo >= base && paHi < base + b.sizeBytes;
        } else {
          // 独占块第 localPage 个 vpn 对应 pfns[localPage] 这片物理页框，有效长度随是否为尾片截断。
          const localPage = vpn - b.vpnBase;
          if (localPage >= 0 && localPage < b.pfns.length) {
            const validLen = Math.max(0, Math.min(4096, b.sizeBytes - localPage * 4096));
            const base = b.pfns[localPage]! * 4096;
            inRange = paLo >= base && paHi < base + validLen;
          }
        }
        // 只要区间端点都落在对应物理槽/页有效字节范围内，由线性映射性质可知中间每字节也都在范围内。
        if (!inRange) errors.push(`I4-① 失败：块 ${b.blockId} VA 翻译后 PA 落在物理槽/页有效字节之外`);
      }
    }

    // I4-② 物理侧：同一映射表内不同块映射到的物理有效字节区间同样两两不相交（防串槽/串页）。
    physIntervals.sort((a, b) => (a.start - b.start) || (a.id - b.id));
    for (let i = 1; i < physIntervals.length; i += 1) {
      if (physIntervals[i - 1]!.end > physIntervals[i]!.start) {
        errors.push(`${nt.label} 物理有效字节区间重叠：块 ${physIntervals[i - 1]!.id} 与 ${physIntervals[i]!.id}`);
      }
    }

    // 正向/反向页表、PTE.refCount、位图、跨表无别名与空闲片零映射
    // 正表与反表一一对应（size 相等）；位图置 1 位数也必须等于正表项数，防泄漏或重复置位。
    if (table.pfnToVpn.size !== table.pageTable.size) errors.push(`${nt.label} pfnToVpn 与 pageTable 大小不等`);
    const capacity = table.vpnMax - table.vpnMin + 1;
    if (countBitmapBits(table.vpnBitmap, capacity) !== table.pageTable.size) errors.push(`${nt.label} vpnBitmap 置位数与 pageTable.size 不等`);

    for (const [vpn, pte] of table.pageTable) {
      // 逐项核对 PTE 键与字段 vpn 相等、位于本表号段内、位图置位、反查表指回同一 vpn。
      if (vpn < table.vpnMin || vpn > table.vpnMax || pte.vpn !== vpn) errors.push(`${nt.label} PTE 键/vpn 越界或不一致：${vpn}`);
      if (!isBitmapBitSet(table.vpnBitmap, vpn - table.vpnMin)) errors.push(`${nt.label} vpn=${vpn} 位图位未置位`);
      if (table.pfnToVpn.get(pte.pfn) !== vpn) errors.push(`${nt.label} pfnToVpn 反查不一致：pfn=${pte.pfn}`);
      // PTE 严禁携带 byteOffsetInPage 或 blockId 自定义字段，确保严格使用标准硬件页式结构。
      if (Object.prototype.hasOwnProperty.call(pte, 'byteOffsetInPage') || Object.prototype.hasOwnProperty.call(pte, 'blockId')) {
        errors.push(`PTE 含非法自定义字段（byteOffsetInPage/blockId）`);
      }
      // I4-④：全局跨表唯一映射检查（同一 pfn 不可在两张表或两个 vpn 下各有一条 PTE）。
      if (pfnMappedGlobal.has(pte.pfn)) errors.push(`I4-④ 失败：物理片 ${pte.pfn} 被多个表或 vpn 重复映射`);
      pfnMappedGlobal.add(pte.pfn);
      // 空闲片（公共或 G3 私有）绝不允许残留 PTE，防止释放后旧虚拟地址还能访问到已复用页框。
      if (ctx.freeFrames.has(pte.pfn)) errors.push(`I4-④ 失败：FreePool 空闲片 ${pte.pfn} 存在 PTE`);
      if (poolMode === 'G3_QUOTA' && ctx.isPrivateFreeFrame(pte.pfn)) errors.push(`G3 私有空闲片 ${pte.pfn} 存在 PTE`);

      const slab = slabPages.get(pte.pfn);
      if (slab) {
        // Slab 页必须映射在它类别对应的映射表内（共享页只在 SHARED 表，私有页只在 ownerPid 表），且 refCount==liveSlots。
        const expectedKey = slab.pageKind === 'USER_SHARED' ? 'SHARED' : 'P:' + slab.ownerPid;
        if (nt.key !== expectedKey) errors.push(`Slab 页 ${pte.pfn} 映射在错误的映射表 ${nt.key}`);
        if (pte.refCount !== slab.liveSlots) errors.push(`PTE(vpn=${vpn}) refCount=${pte.refCount} != Slab liveSlots=${slab.liveSlots}`);
      } else {
        // 非 Slab 页的 PTE 必须能归属于某个存活独占块，且建在块声明的映射表内、refCount 恒为 1。
        const ownerBid = groupFrameOwner[pte.pfn] ?? 0;
        if (ownerBid === 0) {
          errors.push(`孤儿 PTE：物理片 ${pte.pfn} 无任何存活块/非空 Slab 页归属`);
        } else {
          const ownerBlock = blocks.get(ownerBid)!;
          if (nt.key !== tableKeyForBlock(ownerBlock)) errors.push(`独占块 ${ownerBid} 的物理片 ${pte.pfn} 映射在错误的表 ${nt.key}`);
          if (pte.refCount !== 1) errors.push(`独占片 ${pte.pfn} PTE.refCount=${pte.refCount} 应恒为 1`);
        }
      }
    }
  }

  // 所有非空 Slab 页与所有存活独占块在各自映射表上都必须存在映射（反查 pageTable.size 已经核对无多余项）
  for (const page of slabPages.values()) {
    // 正向覆盖检查：非空 Slab 页在反查表与正表中都必须找得到自己的映射项（防漏建 PTE）。
    const named = tableForPage(ctx, page);
    if (!named) continue;
    const vpn = named.table.pfnToVpn.get(page.pfn);
    if (vpn === undefined || !named.table.pageTable.has(vpn)) errors.push(`非空 Slab 页 ${page.pfn} 缺少有效映射`);
  }
  // 独占块逐片正向覆盖检查：每个 pfns[i] 都必须通过反查找到 vpn，且该 vpn 在正表中确有 PTE。
  for (const bid of ctx.aliveBlockIds) {
    const b = blocks.get(bid);
    if (!b || b.freed || b.isSlabSlot) continue;
    const listKey = tableKeyForBlock(b);
    const nt = namedTables.find((t) => t.key === listKey);
    if (!nt) {
      errors.push(`独占块 ${bid} 找不到对应映射表 ${listKey}`);
      continue;
    }
    for (let i = 0; i < b.pfns.length; i += 1) {
      const vpn = nt.table.pfnToVpn.get(b.pfns[i]!);
      if (vpn === undefined || !nt.table.pageTable.has(vpn)) errors.push(`独占块 ${bid} 物理片 ${b.pfns[i]} 无正向映射`);
    }
  }

  // 7. 栈索引一致性：stackBlockIds 用于保护栈块不被用户 sys_free 误释放，故只能含未释放、非延迟的用户/内核栈块。
  for (const id of ctx.stackBlockIds) {
    const b = blocks.get(id);
    if (!b || b.freed || b.pendingExitReclaim) errors.push(`stackBlockIds 含已释放或延迟块 ${id}`);
    if (b && b.channel !== 'USER_STACK' && b.channel !== 'KERNEL_STACK') errors.push(`stackBlockIds 含非栈块 ${id}`);
  }

  // 8. 字节守恒恒等式（§4.2）
  let livePayloadBytes = 0;
  let sizeRoundingWasteBytes = 0;
  let bigTailWasteBytes = 0;
  for (const bid of ctx.aliveBlockIds) {
    const b = blocks.get(bid);
    if (!b || b.freed) continue;
    // 有效负载计 sizeBytes；槽内取整损耗计 (slotSize-sizeBytes)；独占组页尾未用字节计 (片数*4096-sizeBytes)。
    livePayloadBytes += b.sizeBytes;
    if (b.isSlabSlot) sizeRoundingWasteBytes += (b.slotSize - b.sizeBytes);
    else bigTailWasteBytes += (b.pfns.length * 4096 - b.sizeBytes);
  }
  // 非空 Slab 页内部未占用空槽字节（含共享页空槽，保证全容量口径无遗漏）。
  let emptySlotBytes = 0;
  for (const page of slabPages.values()) emptySlotBytes += (page.totalSlots - page.liveSlots) * page.slotSize;
  // G3 私有空闲片字节单列；基础设施栈片因属于未释放独占块，其 4096 字节已完整计入 livePayloadBytes，绝不重复加。
  let g3PrivateFreeBytes = 0;
  if (poolMode === 'G3_QUOTA') {
    for (const z of zones) g3PrivateFreeBytes += z.privateFreePfns.size * 4096;
  }
  const totalBytes = totalFrames * 4096;
  // 六大互斥去向之和必须精确等于总物理字节（4096*4096 = 16777216），任一字节丢失或重复计账都会在此暴露。
  const sumBytes = livePayloadBytes + sizeRoundingWasteBytes + emptySlotBytes + bigTailWasteBytes + ctx.freeFrames.size * 4096 + g3PrivateFreeBytes;
  if (sumBytes !== totalBytes) {
    errors.push(`字节守恒失败：sum=${sumBytes} != total=${totalBytes} (payload=${livePayloadBytes}, round=${sizeRoundingWasteBytes}, empty=${emptySlotBytes}, tail=${bigTailWasteBytes}, free=${ctx.freeFrames.size * 4096}, g3Free=${g3PrivateFreeBytes})`);
  }

  return errors;
}
