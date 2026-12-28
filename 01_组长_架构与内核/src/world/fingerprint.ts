/** 跨机器运行指纹（设计 §8.4）：双 32 位 FNV-1a 拼 16 位十六进制，UTF-8 编码，Math.imul 步进。 */

export interface MemoryFingerprintState {
  freePfns: number[]; // 无需预排序，函数内统一按数值升序排
  // 期末仍存活块的规范快照：块号、尺寸、所属寿命区、虚拟地址与占用物理页帧号列表。
  aliveBlocks: Array<{ blockId: number; sizeBytes: number; zoneId: string; vaddr: number; pfns: number[] }>;
  // 全程 Slab 整片腾空并回收的次数。
  slabPagesRecycled: number;
  idleFrameSampleSum: number; // 每 SAMPLE_STRIDE=16 tick 采样的 freePoolFrames 累加积分
  // 宏观 OOM 拒绝总次数与正常释放块累计数（配对反映准入与吞吐）。
  oomRejectCount: number;
  blocksFreedCount: number;
}

export interface RunFingerprintState extends MemoryFingerprintState {
  profileSummary: string; // 画像库按 contextKey 字典序排序后的样本汇总串
}

export function computeRunFingerprint(state: RunFingerprintState): string {
  // 浅拷贝后按数值升序（a-b 比较器，而非默认字符串字典序）排序空闲页帧号，既不修改内核原数组又消除遍历顺序差异。
  const freeSorted = [...state.freePfns].sort((a, b) => a - b);
  // 存活块先拷贝并按 blockId 数值升序排列，消除 Map 插入先后对序列化的影响。
  const blocksSorted = [...state.aliveBlocks]
    .sort((a, b) => a.blockId - b.blockId)
    .map((b) => {
      // 每个块内部的物理页帧列表同样拷贝后数值升序排列并用逗号拼接，再拼上其余关键字段。
      const pfns = [...b.pfns].sort((x, y) => x - y).join(',');
      return `${b.blockId}:${b.sizeBytes}:${b.zoneId}:${b.vaddr}:${pfns}`;
    })
    // 各块序列化串之间用分号分隔，块内部字段用冒号分隔，避免字段值粘连产生歧义。
    .join(';');
  // 汇总 7 段规范文本：空闲帧、存活块、整片回收数、空闲帧积分、OOM 拒绝数、释放块数、画像摘要，统一用 | 分隔。
  const text = [
    freeSorted.join(','),
    blocksSorted,
    String(state.slabPagesRecycled),
    String(state.idleFrameSampleSum),
    String(state.oomRejectCount),
    String(state.blocksFreedCount),
    state.profileSummary,
  ].join('|');
  // 编码为 UTF-8 字节流：保证跨机器（含中文标签）按字节哈希而非平台相关的 UTF-16 码元。
  const bytes = new TextEncoder().encode(text);
  // 双路 32 位 FNV-1a：h1 用标准偏移基 0x811c9dc5，h2 用黄金分割常数 0x9e3779b9 作独立第二偏移基。
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i += 1) {
    // 依次取每个无符号字节；索引访问非空断言由循环边界保证。
    const byte = bytes[i]!;
    // FNV-1a 步进：先异或字节，再乘 FNV 素数 0x01000193（16777619）。
    // Math.imul 保证精确 32 位整数乘法溢出回绕（普通乘法会超 2^53 丢失精度），>>>0 归一为无符号 32 位。
    h1 = Math.imul(h1 ^ byte, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ byte, 0x01000193) >>> 0;
  }
  // 两路各转 16 进制并左侧补零到定长 8 位，拼接成固定 16 位小写十六进制指纹。
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}
