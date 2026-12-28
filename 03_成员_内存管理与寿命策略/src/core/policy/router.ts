/** 唯一权威寿命选区函数 selectZone：G3、G4、A 组与 G5 共用同一打分框架（设计 §6.2）。 */
// 选区路由器类型导入：只依赖类型声明，不 import 推断器内部类也不触碰外部未来字段。
import type {
  DecisionReason, GlobalPressureView, KernelAllocRequest, LifeClass, LifecycleEstimate,
  PolicySwitches, ZoneConfig, ZoneId, ZoneSummary,
} from '../../../../01_组长_架构与内核/src/core/types';

// selectZone 输出结构：目标寿命区 ID、决策原因码和每个候选区的最终得分（供日志与归因展示）。
export interface ZoneSelection {
  targetZoneId: ZoneId;
  reasonCode: DecisionReason;
  zoneScores: Record<string, number>;
}

// 回退区（中性默认区）选择：K=2 没有普通区，选 SLOW 慢区兜底；K=3/5 优先找 NORMAL 普通区，找不到再取首区。
export function fallbackZoneFor(zoneConfigs: ZoneConfig[]): ZoneId {
  if (zoneConfigs.length === 2) {
    const slow = zoneConfigs.find((z) => z.classBucket === 'SLOW' || z.id === 'Z_SLOW');
    return slow?.id ?? zoneConfigs[1]?.id ?? 'Z_SLOW';
  }
  const normal = zoneConfigs.find((z) => z.classBucket === 'NORMAL' || z.id === 'Z_NORMAL');
  return normal?.id ?? zoneConfigs[0]?.id ?? 'Z_NORMAL';
}

// 选区层槽宽换算：与 slab.ts 的 slotSizeFor 同口径，>2048 返回 0 表示非 Slab 大对象（不做页内聚簇加分）。
export function slotSizeForBytes(sizeBytes: number): number {
  if (sizeBytes <= 64) return 64;
  if (sizeBytes <= 128) return 128;
  if (sizeBytes <= 256) return 256;
  if (sizeBytes <= 512) return 512;
  if (sizeBytes <= 1024) return 1024;
  if (sizeBytes <= 2048) return 2048;
  return 0;
}

// K 可配原始适配分矩阵：根据寿命档、快/慢概率千分比、K 模式与区的类别桶返回该区的基础亲和分 rawScore。
// 分值刻意保留梯度而非非黑即白，再经置信度收缩平滑过渡到各区中性分，避免硬阈值附近路由跳变。
function rawScoreRow(
  lifeClass: LifeClass, pFastPermille: number, pSlowPermille: number, kMode: 2 | 3 | 5, bucket: ZoneConfig['classBucket'],
): number {
  if (kMode === 2) {
    // K=2 粗二分矩阵：无普通区，UNKNOWN 给快区 400、慢区 650（略偏保守的慢区，减少快区污染）。
    if (bucket === 'FAST' || bucket === 'UFAST') {
      // 快区视角：短寿 920 最匹配，普通寿命 520 勉强接收，慢寿仅 100 排斥，UNKNOWN 给 400 保留中性退路。
      if (lifeClass === 'FAST') return 920;
      if (lifeClass === 'NORMAL') return 520;
      if (lifeClass === 'SLOW') return 100;
      return 400;
    }
    // 慢区视角：慢寿 920 最高，普通寿命 600 次之，UNKNOWN 给 650 明显高于快区 400，使无方向请求优先慢区。
    if (lifeClass === 'FAST') return 100;
    if (lifeClass === 'NORMAL') return 600;
    if (lifeClass === 'SLOW') return 920;
    return 650;
  }
  if (kMode === 3) {
    // K=3 三档矩阵：UNKNOWN 在快/慢区只得 350，而普通区得 900，天然引导低置信样本进普通区。
    if (bucket === 'FAST' || bucket === 'UFAST') {
      // 快区只热烈欢迎 FAST(920)；NORMAL/SLOW/UNKNOWN 均压到 100~350，防止其它寿命混入拉低快区纯度。
      if (lifeClass === 'FAST') return 920;
      if (lifeClass === 'NORMAL') return 350;
      if (lifeClass === 'SLOW') return 100;
      return 350;
    }
    if (bucket === 'NORMAL') {
      // 普通区是缓冲区与中性吸收池：NORMAL 给 920，UNKNOWN 给 900，两侧寿命误入也只给 420~450 中性分。
      if (lifeClass === 'FAST') return 450;
      if (lifeClass === 'NORMAL') return 920;
      if (lifeClass === 'SLOW') return 420;
      return 900;
    }
    // 慢区只热烈欢迎 SLOW(920)，UNKNOWN 给 350（因为普通区 900 会稳赢它，UNKNOWN 自然流向普通区）。
    if (lifeClass === 'FAST') return 100;
    if (lifeClass === 'NORMAL') return 350;
    if (lifeClass === 'SLOW') return 920;
    return 350;
  }
  // K=5 五档矩阵：超快区(UFAST)与超慢区(USLOW)只在对应寿命方向概率千分比 >=820（高置信 82%）时才给最高分 960，
  // 否则把极端概率不足的高置信样本降级给 FAST/SLOW 普通快慢档区（得 920），避免样本刚满 6 个就被吹进过窄的极端区；
  // 同时对反向长寿概率高的请求给 UFAST 压到 60~80 分，形成双向排斥。
  switch (bucket) {
    case 'UFAST':
      // 超快区：短寿概率 >=82% 给 960 最高优先，普通寿命只给 250，防止中长寿命占住极端快区槽位。
      if (lifeClass === 'FAST') return pFastPermille >= 820 ? 960 : 350;
      if (lifeClass === 'NORMAL') return 250;
      if (lifeClass === 'SLOW') return pSlowPermille >= 820 ? 60 : 80;
      return 200;
    case 'FAST':
      // 普通快区：短寿概率未达 82% 时反而给 FAST 区 920 最高分（主战场），一旦达到 82% 则降为 500 让位给 UFAST。
      if (lifeClass === 'FAST') return pFastPermille >= 820 ? 500 : 920;
      if (lifeClass === 'NORMAL') return 350;
      if (lifeClass === 'SLOW') return 100;
      return 300;
    case 'NORMAL':
      // 普通区：中等寿命 920，UNKNOWN 也有 900 兜底承接低置信样本，FAST/SLOW 概率高时只给 250。
      if (lifeClass === 'FAST') return 250;
      if (lifeClass === 'NORMAL') return 920;
      if (lifeClass === 'SLOW') return 250;
      return 900;
    case 'SLOW':
      // 普通慢区：与 FAST 区镜像对称，长寿概率未达 82% 时 SLOW 区给 920，达 82% 后降为 500 让位给 USLOW。
      if (lifeClass === 'FAST') return 100;
      if (lifeClass === 'NORMAL') return 350;
      if (lifeClass === 'SLOW') return pSlowPermille >= 820 ? 500 : 920;
      return 300;
    case 'USLOW':
      // 超慢区：只接收高置信长寿（>=82%）给 960，短寿请求在此区压到 60~80 分形成排斥隔离。
      if (lifeClass === 'FAST') return pFastPermille >= 820 ? 60 : 80;
      if (lifeClass === 'NORMAL') return 250;
      if (lifeClass === 'SLOW') return pSlowPermille >= 820 ? 960 : 350;
      return 200;
    default:
      return 450;
  }
}

/**
 * ZoneSummary 标准契约不含站点页明细；若调用方附带站点聚簇扩展统计则精确判定 +25，
 * 否则不在选区层猜测站点命中（具体页内第一键由内存层按 6.3 精确过滤）。
 */
// 为什么不在标准 ZoneSummary 里硬凑站点分：标准契约只含各区总体 retainedPermille 等汇总，不含每个站点的页分布；
// 若选区层凭空给所有区 +25，所有区加同一个常数等于没加，反而制造“有聚簇感知”的假象。
// 因此只有调用方显式附带扩展站点明细时才给真实加分；平时返回 false，真正的页内第一键聚簇由内存层 slab.ts 精确执行。
function hasClusterEvidence(summary: ZoneSummary | undefined, slotSize: number, allocSiteId: string): boolean {
  if (!summary || slotSize === 0) return false;
  const ext = summary as ZoneSummary & {
    clusterSiteCounts?: Record<string, number>;
    partialPagesBySite?: Record<string, number> | Map<string, number>;
    clusterSites?: Iterable<string> | Record<string, number>;
  };
  // 兼容三种可选扩展形态：计数映射、Map 型站点桶，以及可迭代集合/字典，全部要求明确记录该站点存在才判命中。
  if (ext.clusterSiteCounts && (ext.clusterSiteCounts[allocSiteId] ?? 0) > 0) return true;
  // 兼容 partialPagesBySite 扩展字段（Map 或普通对象两种容器类型），统计值 >0 才认作存在同站点未满页。
  const bySite = ext.partialPagesBySite;
  if (bySite instanceof Map) return (bySite.get(allocSiteId) ?? 0) > 0;
  if (bySite && (bySite[allocSiteId] ?? 0) > 0) return true;
  if (ext.clusterSites) {
    // 兼容可迭代容器（Set/数组）与普通键值对象：有 Symbol.iterator 就迭代比对字符串，否则按键查计数。
    const iterable = (ext.clusterSites as { [Symbol.iterator]?: unknown })[Symbol.iterator];
    if (typeof iterable === 'function') {
      for (const item of ext.clusterSites as Iterable<unknown>) if (item === allocSiteId) return true;
    } else {
      const rec = ext.clusterSites as Record<string, number>;
      if ((rec[allocSiteId] ?? 0) > 0) return true;
    }
  }
  return false;
}

export function selectZone(
  req: KernelAllocRequest,
  estimate: LifecycleEstimate,
  zoneConfigs: ZoneConfig[],
  zones: ZoneSummary[],
  pressure: GlobalPressureView,
  switches: PolicySwitches,
): ZoneSelection {
  // 全局水位 pressure 不在分区选区打分中直接加权：分区间接共享同一 FreePool，压力统一通过各区自身半满滞留率反映，
  // 避免全局池一紧张就把短寿请求也推进慢区（破坏寿命纯度）。保留形参并 void 引用满足接口契约。
  void pressure;
  const zoneScores: Record<string, number> = {};
  const fallbackZoneId = fallbackZoneFor(zoneConfigs);

  // 先把所有配置区的得分初始化为 0，确保即使走铁律提前返回也有完整的各区得分字段可展示。
  for (const cfg of zoneConfigs) zoneScores[cfg.id] = 0;

  // 铁律优先短路（路由降级链最前端）：栈与内核自有缓冲不参与寿命打分，直接回退区并给出专属原因码。
  // 实际内存层对这两类也走独立基础设施通道，这里同步兜底防止直接调用 selectZone 的测试或未来调用方误给它们打寿命分。
  if (req.channel === 'KERNEL_STACK' || req.channel === 'USER_STACK' || req.isKernelStack) {
    return { targetZoneId: fallbackZoneId, reasonCode: 'RC_STACK_INFRA', zoneScores };
  }
  if (req.channel === 'KERNEL_BUFFER' || req.isKernelOwned) {
    return { targetZoneId: fallbackZoneId, reasonCode: 'RC_KERNEL_CACHE', zoneScores };
  }
  if (zoneConfigs.length === 0) {
    return { targetZoneId: fallbackZoneId, reasonCode: 'RC_LIFE_ZONE_NEW', zoneScores };
  }

  // 识别 K 模式（优先看是否存在超快/超慢类别桶以兼容自定义配置，再按长度判 2/3）。
  const isK5 = zoneConfigs.some((z) => z.classBucket === 'UFAST' || z.id === 'Z_UFAST');
  const kMode: 2 | 3 | 5 = isK5 ? 5 : zoneConfigs.length === 2 ? 2 : 3;
  const slotSize = slotSizeForBytes(req.sizeBytes);
  const isSmall = req.sizeBytes <= 2048;

  let bestId: ZoneId = zoneConfigs[0]!.id;
  let bestScore = -1;
  for (let index = 0; index < zoneConfigs.length; index += 1) {
    const cfg = zoneConfigs[index]!;
    const raw = rawScoreRow(estimate.lifeClass, estimate.pFastPermille, estimate.pSlowPermille, kMode, cfg.classBucket);
    // 置信度收缩公式：score1 = (raw*conf + neutralScore* (1000-conf)) / 1000。
    // 为什么用 cfg.neutralScorePermille 而非写死“普通区”的中性分：每个区自带自己的中性分（普通区 850、快慢区 450），
    // 这样在 K=2 无普通区时收缩公式依然成立，且低置信度请求被各区自然拉开梯度而非所有区同分随机。
    const conf = Math.min(1000, Math.max(0, estimate.confidencePermille));
    const score1 = Math.floor((raw * conf + cfg.neutralScorePermille * (1000 - conf)) / 1000);

    const summary = zones.find((z) => z.zoneId === cfg.id) ?? zones[index];
    // 压力扣分只对 <=2048B 的 Slab 小对象生效（大对象走独占整片组，页内半满滞留与它无关）：
    // 当该区非共享半满滞留率超过 30%（retainedPermille > 300）时按超出部分/5 扣分，最多扣 60 分（下限 -60），
    // 防止高置信短寿对象无节制涌入已经严重碎片化的快区。
    let pressureAdjust = 0;
    if (isSmall && summary && summary.retainedPermille > 300) {
      pressureAdjust = -Math.min(60, Math.floor((summary.retainedPermille - 300) / 5));
    }
    // 聚簇加分 +25：同样只对小对象、聚簇开关开启、寿命档非 UNKNOWN 且有明确站点证据时给予，避免未学清上下文乱聚簇。
    const clusterBonus = isSmall && switches.enable_context_cluster && estimate.lifeClass !== 'UNKNOWN'
      && hasClusterEvidence(summary, slotSize, req.allocSiteId) ? 25 : 0;

    // 总分夹紧在 [0,1000] 千分比区间，保证分数条与日志数值规整。
    const score = Math.min(1000, Math.max(0, score1 + pressureAdjust + clusterBonus));
    zoneScores[cfg.id] = score;
    // 严格大于才替换：平分按 zones 配置数组顺序在前者胜（如 FAST 排在 NORMAL 前，同分时稳定落前者，绝不随机）。
    if (score > bestScore) {
      bestScore = score;
      bestId = cfg.id;
    }
  }

  // reasonCode 归因：仅当推断寿命档为 UNKNOWN 且最终落在回退中性区时记 RC_UNKNOWN_NORMAL，其余选区结果记 RC_LIFE_ZONE_NEW；
  // 页内是否命中同站点/未满页由内存层在选完页后覆写更精细的 RC_LIFE_SITE_PAGE / RC_LIFE_ZONE_PARTIAL 等原因码。
  const reasonCode: DecisionReason = estimate.lifeClass === 'UNKNOWN' && bestId === fallbackZoneId
    ? 'RC_UNKNOWN_NORMAL'
    : 'RC_LIFE_ZONE_NEW';
  return { targetZoneId: bestId, reasonCode, zoneScores };
}
