/** 策略层公共门面：对外统一导出 PolicyEngine、预设、选区纯函数与诊断类型。 */
// 对外门面只转发内部 policy/ 子模块实现，保持外部导入路径统一为 './policy'，隐藏目录内部文件布局。
export { PolicyEngine, LifecyclePolicy, type ContextDebugInfo, type PolicyEngineOptions } from './policy/engine';
// 导出策略组预设真值表与查询函数：桌面 UI 下拉用 UI_POLICY_GROUP_IDS 过滤掉先知参考组，无头实验用完整列表。
export {
  POLICY_PRESETS, POLICY_GROUP_IDS, UI_POLICY_GROUP_IDS, ALL_TRUE_SWITCHES,
  getPolicyPreset, getZonePresets,
} from './policy/presets';
// 预设静态类型导出。
export type { PolicyGroupId, PolicyPreset } from './policy/preset_types';
// 导出唯一权威寿命选区纯函数 selectZone 及其回退区、槽宽辅助函数，供无头测试直接验证路由规则。
export { selectZone, fallbackZoneFor, slotSizeForBytes, type ZoneSelection } from './policy/router';
// 导出生命周期追踪器类与进程画像类型，用于行为标签单测与诊断面板。
export {
  LifecycleMonitor, type ObservedProcessProfile,
} from './policy/lifecycle_monitor';
// 导出 32 槽上下文画像库与上下文键构造函数，保证内外上下文键格式一致。
export { ProfileStore, buildContextKey, type ContextStat } from './policy/profile_store';
// 导出寿命后验推断纯函数、先验表与阈值常量，便于在固定输入下做确定性的公式级单元测试。
export {
  LifecycleInferencer, inferLifecycle, computeEvidenceWeights, classifyLifeClass,
  BEHAVIOR_PRIORS, ALPHA, WINDOW_N, FAST_LIFE_MAX_TICKS, SLOW_LIFE_MIN_TICKS,
  type InferEvidenceInput, type EvidenceWeights, type PriorTriple,
} from './policy/inferencer';
