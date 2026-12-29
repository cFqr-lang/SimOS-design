/**
 * 视图三“固有对照方案预设”与“场景-策略可比性约束”仲裁器（设计 §6.5 / §7.4 / §10.5）。
 *
 * 解决的问题：
 * 1. 不同测试场景验证的科学假设不同（如 S2 测同尺寸混放、S5 测零预留抗洪峰、S6 测相位再学习、S4 测冷启动周转，
 *    S3 仅用于视图二线程同步拓扑），随意混搭无意义或物理条件不匹配的算法会导致反直觉的误导图表；
 * 2. 同时保留“一键切换标准固化对比方案”与“在合法范围内的自主微调下拉”两条路径，并严格仲裁优先级：
 *    用户手工改动参数后，先校验该组合在目标场景下是否具有可比性——
 *    · 具有可比性：严格尊重用户手工选择的对比组合；
 *    · 不具有可比性：自动回退到对应的固有标准对比方案并给出原因说明，绝不静默展示错误对照。
 */
import type { PolicyGroupId } from '../../../03_成员_内存管理与寿命策略/src/core/policy';
import type { ScenarioId } from '../world/scenario_types';

// 视图三允许参与内存策略对比的场景清单（排除纯粹演示线程/锁/队列拓扑的 S3）。
export type CompareScenarioId = Exclude<ScenarioId, 'S3'>;

export const COMPARE_SCENARIO_IDS: readonly CompareScenarioId[] = [
  'S2', 'S5', 'S6', 'S4', 'S1', 'H-S1', 'H-S2', 'CUSTOM',
];

// 标准固化对比方案唯一编号（'custom' 表示用户在可比约束下做了自主微调）。
export type StandardComparePresetId =
  | 'exp_h1_interleave'
  | 'exp_h2_surge'
  | 'exp_h3_phase'
  | 'exp_cold_turn';

export type ComparePresetSelectValue = StandardComparePresetId | 'custom';

// 单条标准固化对比方案定义。
export interface StandardComparePreset {
  id: StandardComparePresetId;
  label: string;
  shortLabel: string;
  scenarioId: CompareScenarioId;
  baselinePolicy: PolicyGroupId;
  oursPolicy: PolicyGroupId;
  recommendedTicks: number;
  rationale: string;
}

// 四个面向核心研究假设的一键固化实验方案：每个都保证左右对照与场景严格匹配且直观拉开优势。
export const STANDARD_COMPARE_PRESETS: readonly StandardComparePreset[] = [
  {
    id: 'exp_h1_interleave',
    label: '固有方案 1 · 抗混放碎片（S2：G1_FF vs G4_OURS）',
    shortLabel: '固有 1：S2 抗混放碎片',
    scenarioId: 'S2',
    baselinePolicy: 'G1_FF',
    oursPolicy: 'G4_OURS',
    recommendedTicks: 20000,
    rationale: '同尺寸长短寿命浪潮交错场景，完整展现 G4 在半满率、滞留字节、Slab 归还与合并搬移上的全线优势。',
  },
  {
    id: 'exp_h2_surge',
    label: '固有方案 2 · 零预留抗洪峰（S5：G3_FQ vs G4_OURS）',
    shortLabel: '固有 2：S5 抗洪峰保底',
    scenarioId: 'S5',
    baselinePolicy: 'G3_FQ',
    oursPolicy: 'G4_OURS',
    recommendedTicks: 20000,
    rationale: '偏斜洪峰与 DMA 钉页场景：对比固定配额 G3_FQ 与零预留公共池 G4_OURS 的 OOM 拒绝与准入率差距。',
  },
  {
    id: 'exp_h3_phase',
    label: '固有方案 3 · 动态相位再学习（S6：G6 纯站点 vs G4_OURS）',
    shortLabel: '固有 3：S6 相位再学习',
    scenarioId: 'S6',
    baselinePolicy: 'G6_SITE_ONLY',
    oursPolicy: 'G4_OURS',
    recommendedTicks: 20000,
    rationale: '同代码路径寿命反转场景：对比无在线画像的纯静态站点聚簇 G6 与可动态翻转适应的 G4。',
  },
  {
    id: 'exp_cold_turn',
    label: '固有方案 4 · 冷启动周转加速（S4：G1_FF vs G4_OURS）',
    shortLabel: '固有 4：S4 冷启动周转',
    scenarioId: 'S4',
    baselinePolicy: 'G1_FF',
    oursPolicy: 'G4_OURS',
    recommendedTicks: 20000,
    rationale: '未知新程序冷启动学习场景：对比全局混放 G1_FF，观测冷启动收敛后 Slab 整片归还周转倍率提升。',
  },
];

// 每个对比场景的可比性规则：限定该场景下科学成立的左侧普通对照池与右侧自研/消融池。
export interface ScenarioCompareRule {
  defaultPresetId: StandardComparePresetId;
  allowedBaselines: readonly PolicyGroupId[];
  allowedOurs: readonly PolicyGroupId[];
  focusSummary: string;
  ruleNotice: string;
}

const ALL_OUR_POLICIES: readonly PolicyGroupId[] = [
  'G4_OURS', 'A1_NO_PROFILE', 'A2_NO_BEHAV', 'A3_NO_ANCHOR', 'A4_NO_CLUSTER', 'A5_NO_COMPACT',
];

const GENERAL_BASELINES: readonly PolicyGroupId[] = [
  'G1_FF', 'G2_BF', 'C1_NF', 'C2_WF', 'C3_QF', 'G6_SITE_ONLY', 'G3_FQ',
];

export const SCENARIO_COMPARE_RULES: Record<CompareScenarioId, ScenarioCompareRule> = {
  S2: {
    defaultPresetId: 'exp_h1_interleave',
    allowedBaselines: GENERAL_BASELINES,
    allowedOurs: ALL_OUR_POLICIES,
    focusSummary: 'S2 同尺寸寿命交错：可与全系列全局混放及固定配额对比半满率、滞留字节、Slab 归还与搬移。',
    ruleNotice: 'S2 支持全部传统基线（G1/G2/C1~C3/G6/G3）及 G4 全套消融组自主微调。',
  },
  S5: {
    defaultPresetId: 'exp_h2_surge',
    // S5 中快/慢块尺寸本就不同且洪峰以 32KB 大对象直通公共池为主，仅固定配额 G3_FQ 与零预留方案具有清晰对照意义
    allowedBaselines: ['G3_FQ'],
    allowedOurs: ['G4_OURS', 'A3_NO_ANCHOR', 'A5_NO_COMPACT'],
    focusSummary: 'S5 偏斜洪峰保卫战：仅与固定配额 G3_FQ 对比（零预留公共池保准入 / 零 OOM 与周转）。',
    ruleNotice: 'S5 约束：因快慢尺寸本不混页且主压在公共池配额，左侧仅开放固定配额 G3_FQ；全局混放不具同口径可比性。',
  },
  S6: {
    defaultPresetId: 'exp_h3_phase',
    // S6 测试同站点寿命反转再学习：重点对比静态站点聚簇 G6 与传统全局混放，以及学习/画像消融 A1/A2
    allowedBaselines: ['G6_SITE_ONLY', 'G1_FF', 'G2_BF'],
    allowedOurs: ['G4_OURS', 'A1_NO_PROFILE', 'A2_NO_BEHAV'],
    focusSummary: 'S6 相位切换再学习：聚焦对比纯静态站点 G6_SITE_ONLY（及 G1/G2 与画像消融 A1/A2）。',
    ruleNotice: 'S6 约束：聚焦静态站点 G6_SITE_ONLY、全局混放 G1/G2 与学习消融 A1/A2；固定配额 G3_FQ 不参与本场景对比。',
  },
  S4: {
    defaultPresetId: 'exp_cold_turn',
    // S4 轻载稳态流主要检验冷启动学习对物理页周转（Slab 归还）的拉升，避免与少开尾页的 BF/QF 错位比滞留字节
    allowedBaselines: ['G1_FF', 'G6_SITE_ONLY'],
    allowedOurs: ['G4_OURS', 'A1_NO_PROFILE', 'A2_NO_BEHAV'],
    focusSummary: 'S4 冷启动学习（轻载 ~110 片）：聚焦对比 G1_FF / G6_SITE_ONLY 的 Slab 整片归还周转提升。',
    ruleNotice: 'S4 约束：轻载稳态流下仅开放 G1_FF / G6_SITE_ONLY 及学习消融 A1/A2 观测周转效率与收敛。',
  },
  S1: {
    defaultPresetId: 'exp_h1_interleave',
    allowedBaselines: GENERAL_BASELINES,
    allowedOurs: ALL_OUR_POLICIES,
    focusSummary: 'S1 综合混合场景：支持传统基线（G1/G2/C1~C3/G6/G3）与自研/消融方案全面对比。',
    ruleNotice: 'S1 支持全部普通对照与自研消融组自主微调对比。',
  },
  'H-S1': {
    defaultPresetId: 'exp_h1_interleave',
    allowedBaselines: GENERAL_BASELINES,
    allowedOurs: ALL_OUR_POLICIES,
    focusSummary: 'H-S1 留出非均匀尺寸混合寿命场景：支持全系列基线与消融对比验证泛化能力。',
    ruleNotice: 'H-S1 支持全部普通对照与自研消融组自主微调对比。',
  },
  'H-S2': {
    defaultPresetId: 'exp_h1_interleave',
    allowedBaselines: GENERAL_BASELINES,
    allowedOurs: ALL_OUR_POLICIES,
    focusSummary: 'H-S2 留出高共享与混合 I/O 场景：支持全系列基线与消融对比验证跨线程与 I/O 表现。',
    ruleNotice: 'H-S2 支持全部普通对照与自研消融组自主微调对比。',
  },
  CUSTOM: {
    defaultPresetId: 'exp_h1_interleave',
    allowedBaselines: GENERAL_BASELINES,
    allowedOurs: ALL_OUR_POLICIES,
    focusSummary: 'CUSTOM 自定义到达率/寿命场景：支持全系列基线与自研方案对比。',
    ruleNotice: 'CUSTOM 支持全部普通对照与自研消融组自主微调对比。',
  },
};

export function isComparableScenarioId(id: string): id is CompareScenarioId {
  return (COMPARE_SCENARIO_IDS as readonly string[]).includes(id);
}

export function getStandardComparePreset(id: StandardComparePresetId): StandardComparePreset {
  return STANDARD_COMPARE_PRESETS.find((p) => p.id === id) ?? STANDARD_COMPARE_PRESETS[0]!;
}

// 在给定候选组与（可能未精确匹配的）参数输入之间查找完全匹配的标准固化方案 ID。
export function matchStandardPresetId(
  scenarioId: CompareScenarioId,
  baselinePolicy: PolicyGroupId,
  oursPolicy: PolicyGroupId,
): StandardComparePresetId | null {
  const hit = STANDARD_COMPARE_PRESETS.find(
    (p) => p.scenarioId === scenarioId && p.baselinePolicy === baselinePolicy && p.oursPolicy === oursPolicy,
  );
  return hit ? hit.id : null;
}

export interface ComparabilityResult {
  comparable: boolean;
  reason?: string;
}

// 判定（场景, 对照策略, 我方策略）三元组是否具备科学可比性。
export function checkPairComparability(
  scenarioId: string,
  baselinePolicy: PolicyGroupId,
  oursPolicy: PolicyGroupId,
): ComparabilityResult {
  if (!isComparableScenarioId(scenarioId)) {
    return {
      comparable: false,
      reason: `场景 ${scenarioId} 属于线程/同步拓扑演示，不作为内存分配策略对比场景`,
    };
  }
  const rule = SCENARIO_COMPARE_RULES[scenarioId];
  if (!rule.allowedBaselines.includes(baselinePolicy)) {
    return {
      comparable: false,
      reason: `在 ${scenarioId} 下，对照策略 ${baselinePolicy} 与本方案不具备有效可比性（${rule.ruleNotice}）`,
    };
  }
  if (!rule.allowedOurs.includes(oursPolicy)) {
    return {
      comparable: false,
      reason: `在 ${scenarioId} 下，自研/消融策略 ${oursPolicy} 不适用当前验证假设（${rule.ruleNotice}）`,
    };
  }
  return { comparable: true };
}

export interface ResolveCompareRequest {
  // 用户刚操作的目标参数（自主微调结果）
  scenarioId: string;
  baselinePolicy: PolicyGroupId;
  oursPolicy: PolicyGroupId;
  durationTicks: number;
  // 操作前激活的标准固化方案（无可比性时的优先兜底回退依据之一）
  fallbackPresetId?: StandardComparePresetId;
}

export interface ResolvedCompareSelection {
  scenarioId: CompareScenarioId;
  baselinePolicy: PolicyGroupId;
  oursPolicy: PolicyGroupId;
  durationTicks: number;
  presetValue: ComparePresetSelectValue;
  usedFallback: boolean;
  fallbackReason?: string;
}

/**
 * 核心仲裁逻辑（防止一键固化方案与自主微调下拉发生冲突）：
 * 1. 先检查用户所选（scenarioId, baselinePolicy, oursPolicy）是否具有可比性；
 * 2. 若具备可比性：完全尊重用户所选（若恰好与某固有方案一致则自动高亮对应固有方案，否则标记为 custom）；
 * 3. 若不具备可比性：自动按当前场景对应的固有标准方案（若场景本身不可比则回退 fallbackPresetId）执行，
 *    并返回 usedFallback=true 及明确中文原因供界面提示。
 */
export function resolveCompareSelection(req: ResolveCompareRequest): ResolvedCompareSelection {
  const safeDuration = Number.isFinite(req.durationTicks)
    ? Math.max(1000, Math.min(200000, Math.floor(req.durationTicks)))
    : 20000;

  const check = checkPairComparability(req.scenarioId, req.baselinePolicy, req.oursPolicy);
  if (check.comparable && isComparableScenarioId(req.scenarioId)) {
    const matched = matchStandardPresetId(req.scenarioId, req.baselinePolicy, req.oursPolicy);
    return {
      scenarioId: req.scenarioId,
      baselinePolicy: req.baselinePolicy,
      oursPolicy: req.oursPolicy,
      durationTicks: safeDuration,
      presetValue: matched ?? 'custom',
      usedFallback: false,
    };
  }

  // 不可比时确定回退的目标固有方案：
  // - 若用户选了一个有效对比场景，优先落在该场景对应的固有对比方案；
  // - 若场景本身非法（如 S3），才回退到用户此前激活的 fallbackPresetId。
  const targetPresetId = isComparableScenarioId(req.scenarioId)
    ? SCENARIO_COMPARE_RULES[req.scenarioId].defaultPresetId
    : (req.fallbackPresetId ?? 'exp_h1_interleave');
  const preset = getStandardComparePreset(targetPresetId);

  return {
    scenarioId: preset.scenarioId,
    baselinePolicy: preset.baselinePolicy,
    oursPolicy: preset.oursPolicy,
    durationTicks: safeDuration,
    presetValue: preset.id,
    usedFallback: true,
    fallbackReason: check.reason ?? `当前组合不具备可比性，已回退到「${preset.shortLabel}」`,
  };
}
