/** G5 Oracle 先知意图档路由参考（仅供无头实验层调用，绝不被 src/ 引用，也非理论上界）。 */
import type {
  AllocDecision, GlobalPressureView, KernelAllocRequest, LifeClass, LifecycleEstimate,
  PolicySwitches, ZoneSummary,
} from '../../01_组长_架构与内核/src/core/types';
import { selectZone } from '../src/core/policy/router';
import { getZonePresets } from '../src/core/policy/presets';

// 先知参考组把全部功能开关置为开启，排除机制未开导致的干扰，只替换寿命估计来源。
const ORACLE_SWITCHES: PolicySwitches = {
  enable_behavior_trace: true,
  enable_online_profile: true,
  enable_anchor_bind: true,
  enable_context_cluster: true,
  enable_compaction: true,
};

// 把离散的先知意图档包装成主方案选区函数能直接消费的伪生命周期估计。
// 概率固定给目标档 900‰、其余两档各 50‰、置信度 900‰（千分制合计 1000）；
// 未知档给 333/334/333 近似均匀分布，保持千分制总和为 1000。
function oracleEstimate(lifeClass: LifeClass): LifecycleEstimate {
  if (lifeClass === 'FAST') {
    return { lifeClass, behaviorTag: 'BT_UNKNOWN', pFastPermille: 900, pNormalPermille: 50, pSlowPermille: 50, confidencePermille: 900, effectiveSamples: 0 };
  }
  if (lifeClass === 'NORMAL') {
    return { lifeClass, behaviorTag: 'BT_UNKNOWN', pFastPermille: 50, pNormalPermille: 900, pSlowPermille: 50, confidencePermille: 900, effectiveSamples: 0 };
  }
  if (lifeClass === 'SLOW') {
    return { lifeClass, behaviorTag: 'BT_UNKNOWN', pFastPermille: 50, pNormalPermille: 50, pSlowPermille: 900, confidencePermille: 900, effectiveSamples: 0 };
  }
  return { lifeClass: 'UNKNOWN', behaviorTag: 'BT_UNKNOWN', pFastPermille: 333, pNormalPermille: 334, pSlowPermille: 333, confidencePermille: 900, effectiveSamples: 0 };
}

// 先知分配决策：仅“寿命标签”来自负载计划先知，选区打分、区域预设与合并请求阈值完全复用主方案规则，
// 因此它只是“先知意图寿命档参考”，不代表任何数学意义上的理论全局上界。
export function decideOracleAllocation(
  req: KernelAllocRequest,
  zones: ZoneSummary[],
  pressure: GlobalPressureView,
  lifeClass: LifeClass,
  kConfig: 2 | 3 | 5 = 3,
): AllocDecision {
  const zoneConfigs = getZonePresets(kConfig);
  const estimate = oracleEstimate(lifeClass);
  const selection = selectZone(req, estimate, zoneConfigs, zones, pressure, ORACLE_SWITCHES);
  const targetSummary = zones.find((z) => z.zoneId === selection.targetZoneId);
  // 基础设施铁律通道：内核栈/栈池（RC_STACK_INFRA）与内核缓存（RC_KERNEL_CACHE）请求不参与寿命聚簇与合并整理。
  const isInfra = selection.reasonCode === 'RC_STACK_INFRA' || selection.reasonCode === 'RC_KERNEL_CACHE';
  const reasonText = isInfra
    ? `Oracle 通道铁律分支：${selection.reasonCode}，目标区域 ${selection.targetZoneId}（先知意图档参考非理论上界）。`
    : `Oracle 先知意图寿命档参考（非理论上界）：计划意图档 ${lifeClass} 经主方案选区规则路由至 ${selection.targetZoneId}。`;

  return {
    targetZoneId: selection.targetZoneId,
    lifeClassUsed: lifeClass,
    reasonCode: selection.reasonCode,
    reasonText,
    zoneScores: selection.zoneScores,
    // 非基础设施请求在全局空闲池紧张（≤120‰）或目标区滞留率偏高（>500‰）时请求页合并整理。
    requestPageMerge: !isInfra && (pressure.freePoolPermille <= 120 || (targetSummary?.retainedPermille ?? 0) > 500),
  };
}
