/**
 * G5 先知意图寿命档路由桥（设计 §6.5 L1110、§7.4.1）。
 * 位于 tools/ 目录：唯一允许引用 oracle_policy 的实验层，绝不进入 src/。
 * 仅通过第 4 参 queryCurrentOrdinals 查询当前序号三元组，不持有任何 MemoryDeps 实例。
 */
import type { KernelOptions, LifeClass } from '../../01_组长_架构与内核/src/core/types';
import { getPlannedHoldRange } from '../../04_成员_设备世界与可视化/src/world/planned_hold';
import { decideOracleAllocation } from './oracle_policy';

// 由负载模板声明的计划持有区间中点推断先知意图寿命档：≤200 判 FAST、≥2000 判 SLOW，介于其间判 NORMAL。
export function inferOracleLifeClass(
  scenarioId: string,
  allocSiteId: string,
  refTick: number,
): LifeClass {
  const [lo, hi] = getPlannedHoldRange(scenarioId, allocSiteId, refTick);
  // 取区间中点作为代表持有节拍，消除区间宽度本身对阈值比较的干扰。
  const mid = (lo + hi) / 2;
  if (mid <= 200) return 'FAST';
  if (mid >= 2000) return 'SLOW';
  return 'NORMAL';
}

// 生成可传给 Kernel 的选区覆盖回调，闭包内只固定场景与 K 配置，不持有任何 MemoryDeps 实例。
export function createG5AllocationOverride(
  scenarioId: string,
  kConfig: 2 | 3 | 5 = 3,
): NonNullable<KernelOptions['decideAllocationOverride']> {
  return (req, zones, pressure, queryCurrentOrdinals) => {
    // 只通过内核允许暴露的第 4 参只读序号查询函数取当前序号，refTick 用于定位相位冻结区间。
    const ord = queryCurrentOrdinals(req.allocSiteId);
    // 未知站点（查询返回 null）诚实标为 UNKNOWN，不强行归入三档之一。
    const lifeClass: LifeClass = ord === null
      ? 'UNKNOWN'
      : inferOracleLifeClass(scenarioId, req.allocSiteId, ord.refTick);
    return decideOracleAllocation(req, zones, pressure, lifeClass, kConfig);
  };
}
