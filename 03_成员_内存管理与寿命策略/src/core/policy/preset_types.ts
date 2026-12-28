/** 策略组标识与预设类型（纯类型声明，供 policy/ 内部按 './preset_types' 引用，外部按 './policy/preset_types' 引用）。 */
// 纯类型模块：只以 type 导入开关类型，编译后无任何运行时输出代码。
import type { PolicySwitches } from '../../../../01_组长_架构与内核/src/core/types';

// 策略组唯一标识字面量联合类型：设计方案的 11 个实验组 + 3 个经典放置对照，拼写错误可在编译期拦截。
export type PolicyGroupId =
  // 前六项：G1 首次适应、G2 最佳适应、G3 固定配额、G6 纯站点聚簇、G4 本方案、G5 先知参考。
  | 'G1_FF'
  | 'G2_BF'
  | 'G3_FQ'
  | 'G6_SITE_ONLY'
  | 'G4_OURS'
  | 'G5_ORACLE'
  // 三个经典教学对照：C1 循环首次适应、C2 最坏适应、C3 快速适应；三者均走 GLOBAL 混放，不改寿命推断公式。
  | 'C1_NF'
  | 'C2_WF'
  | 'C3_QF'
  // 最后五项：A1~A5 依次对应关闭在线画像、关闭行为先验、关闭锚点回收、关闭聚簇、关闭合并腾空。
  | 'A1_NO_PROFILE'
  | 'A2_NO_BEHAV'
  | 'A3_NO_ANCHOR'
  | 'A4_NO_CLUSTER'
  | 'A5_NO_COMPACT';

// 单个策略组预设结构：把五开关组合、物理池模式、是否寿命分区与全局选页子模式打包成成套配置，切换组时成套应用。
export interface PolicyPreset {
  // 策略组唯一 ID。
  groupId: PolicyGroupId;
  // 完整中文标题与紧凑短标签（分别用于图表标题与窄屏图例）。
  label: string;
  shortLabel: string;
  // 五机制开关配置。
  switches: PolicySwitches;
  // 物理片池模式：GLOBAL 混放、G3 固定配额、LIFETIME_ZONES 零预留分区。
  poolMode: 'GLOBAL' | 'G3_QUOTA' | 'LIFETIME_ZONES';
  // 是否使用寿命区体系（GLOBAL 组为 false，渲染与选区走全局两段份额口径）。
  usesLifetimeZones: boolean;
  // GLOBAL 模式专用子模式：5 个经典放置算法 + SITE 站点聚簇；分区模式固定为 null。
  globalMode: 'FF' | 'BF' | 'WF' | 'NF' | 'QF' | 'SITE' | null;
}
