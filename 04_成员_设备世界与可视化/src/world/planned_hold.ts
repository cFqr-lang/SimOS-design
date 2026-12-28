/** 计划持有期纯函数：无状态、不消耗共享随机游标、跨所有策略组严格一致（设计 §6.5、§7.4.1）。 */
import { hashText, mulberry32 } from '../../../01_组长_架构与内核/src/core/prng';
import {
  SITE_S2_FAST, SITE_S2_SLOW, SITE_S4_FAST, SITE_S4_SLOW, SITE_S5_FAST, SITE_S5_SLOW, SITE_S6_BIZ,
} from './templates';

// 持有期闭区间二元组 [下界 lo, 上界 hi]，单位均为 tick。
export type HoldRange = [number, number];

/** 按场景与站点（S6 另按 refTick 相位）返回冻结持有区间 [lo, hi]（闭区间）。refTick 绝不进入哈希种子。 */
export function getPlannedHoldRange(scenarioId: string, allocSiteId: string, refTick: number): HoldRange {
  if (scenarioId === 'S2') {
    // S2 同尺寸寿命交错：慢会话站点持有 2200~3800 tick，快解析站点持有 60~140 tick。
    if (allocSiteId === SITE_S2_SLOW) return [2200, 3800];
    if (allocSiteId === SITE_S2_FAST) return [60, 140];
  }
  if (scenarioId === 'S4') {
    // S4 冷启动未知负载：快通道业务持有极短（50~90），慢通道持有很长（3500~4500），二者对比鲜明。
    if (allocSiteId === SITE_S4_FAST) return [50, 90];
    if (allocSiteId === SITE_S4_SLOW) return [3500, 4500];
  }
  if (scenarioId === 'S5') {
    // S5 洪峰保卫战：少数慢任务持有 2200~3600，其余快任务（含未命中慢站点键者）持有 60~150。
    if (allocSiteId === SITE_S5_SLOW) return [2200, 3600];
    return [60, 150];
  }
  if (scenarioId === 'S6') {
    // S6 同一站点相位切换：0~4999 为慢寿命相位；5000~11999 切为快寿命相位；12000 起再切回慢寿命相位。
    // refTick 仅在此决定落入哪一档区间，不会混入下方的哈希值。
    if (refTick < 5000) return [2600, 3600];
    if (refTick < 12000) return [60, 110];
    return [2600, 3600];
  }
  if (scenarioId === 'H-S1') {
    // H-S1 三档代表寿命区间：短、中、长，供按站点静态查表的参考逻辑使用（场景实际派生另按时间窗权重抽取）。
    const ranges: HoldRange[] = [[80, 320], [600, 1600], [2400, 4200]];
    // 站点号格式为“函数名@N标签”，用正则捕获 hs1_site_ 与 @ 之间的数字作为站点下标。
    const match = /hs1_site_(\d+)@/.exec(allocSiteId);
    // 站点下标对 3 取模循环映射三档区间；正则不匹配时回退中位档下标 1。
    const index = match ? Number(match[1]) % 3 : 1;
    return ranges[index]!;
  }
  if (scenarioId === 'H-S2') {
    // H-S2 参考区间：站点标识含 fast 视为偏短持有，否则按中长持有处理。
    if (allocSiteId.includes('fast')) return [110, 270];
    return [1500, 2600];
  }
  // 其余场景或未特判站点的默认通用持有区间。
  return [200, 800];
}

export function computePlannedHoldTicks(
  rootSeed: number,
  scenarioId: string,
  refTick: number,
  logicalTaskOrdinal: number,
  allocSiteId: string,
  siteCallOrdinalInTask: number,
): number {
  // 先按场景、站点与相位参考时刻查出闭区间上下界 [lo, hi]。
  const [lo, hi] = getPlannedHoldRange(scenarioId, allocSiteId, refTick);
  // 五元组整数雪崩混合；负整数序号先转 32 位有符号整数保证跨平台一致。
  // 初始种子 = 根种子（转无符号 32 位）与场景名、站点号字符串哈希依次异或，全部截断回 uint32。
  let h = ((rootSeed >>> 0) ^ hashText(scenarioId) ^ hashText(allocSiteId)) >>> 0;
  // 混入逻辑任务序号：| 0 把 -1、-2 等负数安全转成 int32；Math.imul 做精确 32 位乘法不丢高位。
  h = Math.imul(h ^ (logicalTaskOrdinal | 0), 0x85EBCA6B) >>> 0;
  // 无符号右移 13 位后异或（xor-shift），把高位雪崩扩散到中低位。
  h ^= h >>> 13;
  // 混入任务内该站点第几次调用序号，再乘第二个 Murmur 雪崩常数 0xC2B2AE35。
  h = Math.imul(h ^ (siteCallOrdinalInTask | 0), 0xC2B2AE35) >>> 0;
  // 最终 16 位折叠异或完成 fmix 收尾，保证相邻序号输出也剧烈不同。
  h = (h ^ (h >>> 16)) >>> 0;
  // 再经一步 mulberry32 纯函数推进得到最终无符号 32 位随机整数（不读写任何外部游标）。
  const next = mulberry32(h);
  // 除以 2^32 归一化到 [0, 1)，再线性映射并向下取整到闭区间 [lo, hi] 上的均匀整数。
  const u = next / 4294967296;
  return lo + Math.floor(u * (hi - lo + 1));
}
