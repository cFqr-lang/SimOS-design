/** 策略五开关预设、11 个策略组定义与 K=2/3/5 寿命区数组配置（设计 §4.3、§6.5）。 */
// 导入开关与区配置类型，以及策略组 ID 与预设结构的内部类型契约。
import type { PolicySwitches, ZoneConfig } from '../../../../01_组长_架构与内核/src/core/types';
import type { PolicyGroupId, PolicyPreset } from './preset_types';

// 五开关全开基座：消融实验采用“基准方案减一项”的单变量控制思想，统一从全开出发关闭指定一项。
export const ALL_TRUE_SWITCHES: PolicySwitches = {
  enable_behavior_trace: true,
  enable_online_profile: true,
  enable_anchor_bind: true,
  enable_context_cluster: true,
  enable_compaction: true,
};

// 以全开开关为基础覆盖给定子集，返回新对象而非修改共享常量，防止不同预设之间互相污染。
function switchesOf(partial: Partial<PolicySwitches>): PolicySwitches {
  return { ...ALL_TRUE_SWITCHES, ...partial };
}

// 11 个策略组的唯一权威五开关与池模式真值表（方案 §6.5）：改对照参数只允许改这里，禁止各处散写。
export const POLICY_PRESETS: Record<PolicyGroupId, PolicyPreset> = {
  G1_FF: {
    // G1 首次适应基线：全局混放池 + FF 选页；仅保留 anchor_bind（公平启用页缓存按需 LRU），关聚簇与合并腾空。
    groupId: 'G1_FF', label: 'First-Fit 首次适应', shortLabel: 'G1 FF',
    switches: switchesOf({
      enable_behavior_trace: false, enable_online_profile: false,
      enable_context_cluster: false, enable_compaction: false,
    }),
    poolMode: 'GLOBAL', usesLifetimeZones: false, globalMode: 'FF',
  },
  G2_BF: {
    // G2 最佳适应基线：全局混放池 + BF 选页，同样关闭寿命画像、聚簇与合并腾空以隔离“槽位放置规则”影响。
    groupId: 'G2_BF', label: 'Best-Fit 最佳适应', shortLabel: 'G2 BF',
    switches: switchesOf({
      enable_behavior_trace: false, enable_online_profile: false,
      enable_context_cluster: false, enable_compaction: false,
    }),
    poolMode: 'GLOBAL', usesLifetimeZones: false, globalMode: 'BF',
  },
  G3_FQ: {
    // G3 固定配额组：五开关全开但物理池预切固定配额（privateFreePool 私有空闲池），用于对比零预留共享池的收益。
    groupId: 'G3_FQ', label: '固定配额寿命三区', shortLabel: 'G3 固定配额',
    switches: switchesOf({}),
    poolMode: 'G3_QUOTA', usesLifetimeZones: true, globalMode: null,
  },
  G6_SITE_ONLY: {
    // G6 纯站点聚簇对照：关闭行为轨迹与在线寿命画像（不按寿命分区），只开站点聚簇与合并腾空，
    // 用来回答“不靠寿命学习，单靠代码调用点静态聚簇是否已经足够好”。
    groupId: 'G6_SITE_ONLY', label: '纯代码站点聚簇对照', shortLabel: 'G6 纯站点',
    switches: switchesOf({
      enable_behavior_trace: false, enable_online_profile: false,
    }),
    poolMode: 'GLOBAL', usesLifetimeZones: false, globalMode: 'SITE',
  },
  G4_OURS: {
    // G4 本方案主组：零预留共享池 + 寿命分区 + 五机制全开。
    groupId: 'G4_OURS', label: 'SimOS 寿命聚簇方案（本方案）', shortLabel: 'G4 本方案',
    switches: switchesOf({}),
    poolMode: 'LIFETIME_ZONES', usesLifetimeZones: true, globalMode: null,
  },
  G5_ORACLE: {
    // G5 先知参考组：五开关与 G4 完全相同，仅在无头实验中由外部注入“先知选区决策”来给出理论可达上界参考；
    // 同样走寿命分区池与标准 Slab 选页，保证对比的是选区质量上界而非放宽了物理约束。
    groupId: 'G5_ORACLE', label: 'Oracle-Life 先知意图参考', shortLabel: 'G5 Oracle',
    switches: switchesOf({}),
    poolMode: 'LIFETIME_ZONES', usesLifetimeZones: true, globalMode: null,
  },
  C1_NF: {
    // 经典循环首次适应：与 G1 使用相同的全局池和五个开关，只把“每轮从 0 重新找”
    // 换成“从上次放置的后一格绕环继续”，用于观察放置游标对碎片与局部性的影响。
    groupId: 'C1_NF', label: 'Next-Fit 循环首次适应', shortLabel: 'C1 循环首次',
    switches: switchesOf({
      enable_behavior_trace: false, enable_online_profile: false,
      enable_context_cluster: false, enable_compaction: false,
    }),
    poolMode: 'GLOBAL', usesLifetimeZones: false, globalMode: 'NF',
  },
  C2_WF: {
    // 经典最坏适应：总是挑剩余空槽最多的兼容页，和 G2 的 Best Fit 形成相反启发式；
    // 它通常会增加半满页数量，保留其真实缺陷才能作为可信的教材算法对照。
    groupId: 'C2_WF', label: 'Worst-Fit 最坏适应', shortLabel: 'C2 最坏适应',
    switches: switchesOf({
      enable_behavior_trace: false, enable_online_profile: false,
      enable_context_cluster: false, enable_compaction: false,
    }),
    poolMode: 'GLOBAL', usesLifetimeZones: false, globalMode: 'WF',
  },
  C3_QF: {
    // 经典快速适应：按 64B~2048B 精确槽宽维护互不混合的候选桶，桶内以“最近释放/
    // 新开页优先”的 LIFO 热页栈服务下一次申请；不是把桶内选页偷换成最小 PFN 的 FF。
    // 开关配置与 G1/G2 完全一致，确保差异只来自 Quick Fit 的桶与热页复用规则。
    groupId: 'C3_QF', label: 'Quick-Fit 快速适应（尺寸桶）', shortLabel: 'C3 快速适应',
    switches: switchesOf({
      enable_behavior_trace: false, enable_online_profile: false,
      enable_context_cluster: false, enable_compaction: false,
    }),
    poolMode: 'GLOBAL', usesLifetimeZones: false, globalMode: 'QF',
  },
  A1_NO_PROFILE: {
    // 消融 A1 仅关在线寿命画像（online_profile=false）：超龄证据与滑窗观测停用，但行为先验仍可用于冷启动试探。
    groupId: 'A1_NO_PROFILE', label: '消融 A1：关闭在线寿命画像', shortLabel: 'A1 无在线画像',
    switches: switchesOf({ enable_online_profile: false }),
    poolMode: 'LIFETIME_ZONES', usesLifetimeZones: true, globalMode: null,
  },
  A2_NO_BEHAV: {
    // 消融 A2 仅关行为轨迹先验（behavior_trace=false）：行为标签变 BT_UNKNOWN、先验退化为均匀先验，在线滑窗画像照常学习。
    groupId: 'A2_NO_BEHAV', label: '消融 A2：关闭行为轨迹先验', shortLabel: 'A2 无行为先验',
    switches: switchesOf({ enable_behavior_trace: false }),
    poolMode: 'LIFETIME_ZONES', usesLifetimeZones: true, globalMode: null,
  },
  A3_NO_ANCHOR: {
    // 消融 A3 仅关内核锚点按需回收（anchor_bind=false）：缺片救急时不回收干净页缓存，只依靠合并腾空或判 OOM。
    groupId: 'A3_NO_ANCHOR', label: '消融 A3：关闭内核锚点按需回收', shortLabel: 'A3 无锚点LRU',
    switches: switchesOf({ enable_anchor_bind: false }),
    poolMode: 'LIFETIME_ZONES', usesLifetimeZones: true, globalMode: null,
  },
  A4_NO_CLUSTER: {
    // 消融 A4 仅关上下文页片聚簇（context_cluster=false）：选页第一键不做同站点优先，其余寿命分区与学习照旧。
    groupId: 'A4_NO_CLUSTER', label: '消融 A4：关闭上下文页片聚簇', shortLabel: 'A4 无站点聚簇',
    switches: switchesOf({ enable_context_cluster: false }),
    poolMode: 'LIFETIME_ZONES', usesLifetimeZones: true, globalMode: null,
  },
  A5_NO_COMPACT: {
    // 消融 A5 仅关半满页合并腾空（compaction=false）：既不做后台非紧急整理也不在缺片救急时合并，隔离整理的 CPU 代价与收益。
    groupId: 'A5_NO_COMPACT', label: '消融 A5：关闭半满页合并腾空', shortLabel: 'A5 无整理',
    switches: switchesOf({ enable_compaction: false }),
    poolMode: 'LIFETIME_ZONES', usesLifetimeZones: true, globalMode: null,
  },
};

// 固定展示与遍历顺序：论文的原始 11 组顺序与下标完全保留在前，再追加 3 个经典教学对照，
// 同时桌面下拉会自动接收新增组，无需在界面目录另抄一份策略名单。
export const POLICY_GROUP_IDS: PolicyGroupId[] = [
  'G1_FF', 'G2_BF', 'G3_FQ', 'G6_SITE_ONLY', 'G4_OURS', 'G5_ORACLE',
  'A1_NO_PROFILE', 'A2_NO_BEHAV', 'A3_NO_ANCHOR', 'A4_NO_CLUSTER', 'A5_NO_COMPACT',
  'C1_NF', 'C2_WF', 'C3_QF',
];

/** 桌面下拉框展示除 Oracle 外的全部可部署/经典策略组；先知参考只允许无头实验调用。 */
// 先知参考在交互桌面端不可选：避免学生在手动演示里误把“偷看未来意图的上界参考”当成可部署策略对比；
// 仅保留在无头批量实验中作理论天花板参考。
export const UI_POLICY_GROUP_IDS: PolicyGroupId[] = POLICY_GROUP_IDS.filter((id) => id !== 'G5_ORACLE');

export function getPolicyPreset(groupId: string): PolicyPreset {
  if (Object.prototype.hasOwnProperty.call(POLICY_PRESETS, groupId)) {
    const preset = POLICY_PRESETS[groupId as PolicyGroupId];
    // 深拷贝 switches 子对象：调用方对返回开关做局部修改时绝不会篡改 POLICY_PRESETS 里的共享预设常量。
    return { ...preset, switches: { ...preset.switches } };
  }
  // G4_K2 / G4_K5 等区域粒度别名沿用主方案 G4 五开关。
  const base = POLICY_PRESETS.G4_OURS;
  return { ...base, switches: { ...base.switches } };
}

// K=2/3/5 三种粒度对应的寿命区配置：颜色、类别桶与各区自带中性分 neutralScorePermille 一一冻结对应。
const ZONE_PRESETS: Record<2 | 3 | 5, ZoneConfig[]> = {
  2: [
    // K=2 粗二分无普通区，快/慢中性分分别为 450/550，使不确定请求自然偏向较保守的慢区。
    { id: 'Z_FAST', labelName: '快区(短寿命)', shortName: '快', colorHex: '#FF6B4A', classBucket: 'FAST', neutralScorePermille: 450 },
    { id: 'Z_SLOW', labelName: '慢区(长寿命)', shortName: '慢', colorHex: '#3B82F6', classBucket: 'SLOW', neutralScorePermille: 550 },
  ],
  3: [
    // K=3 三档默认配置：普通区中性分 850 最高，确保低置信 UNKNOWN 经收缩后稳定进入普通区。
    { id: 'Z_FAST', labelName: '快区(短寿命)', shortName: '快', colorHex: '#FF6B4A', classBucket: 'FAST', neutralScorePermille: 450 },
    { id: 'Z_NORMAL', labelName: '普通区(普通寿命)', shortName: '普通', colorHex: '#10B981', classBucket: 'NORMAL', neutralScorePermille: 850 },
    { id: 'Z_SLOW', labelName: '慢区(长寿命)', shortName: '慢', colorHex: '#3B82F6', classBucket: 'SLOW', neutralScorePermille: 450 },
  ],
  5: [
    // K=5 五区细分：保留超快与超慢两个极端高置信子区，具体打分回流逻辑由 router.ts 按概率阈值控制。
    { id: 'Z_UFAST', labelName: '超快区(高置信短寿)', shortName: '超快', colorHex: '#FBBF24', classBucket: 'UFAST', neutralScorePermille: 450 },
    { id: 'Z_FAST', labelName: '快区(短寿命)', shortName: '快', colorHex: '#FF6B4A', classBucket: 'FAST', neutralScorePermille: 450 },
    { id: 'Z_NORMAL', labelName: '普通区(普通寿命)', shortName: '普通', colorHex: '#10B981', classBucket: 'NORMAL', neutralScorePermille: 850 },
    { id: 'Z_SLOW', labelName: '慢区(长寿命)', shortName: '慢', colorHex: '#3B82F6', classBucket: 'SLOW', neutralScorePermille: 450 },
    { id: 'Z_USLOW', labelName: '超慢区(高置信长寿)', shortName: '超慢', colorHex: '#6366F1', classBucket: 'USLOW', neutralScorePermille: 450 },
  ],
};

export function getZonePresets(k: 2 | 3 | 5): ZoneConfig[] {
  // 返回逐元素浅拷贝数组，防止调用方修改区配置时改动全局 ZONE_PRESETS 模板。
  return ZONE_PRESETS[k].map((zone) => ({ ...zone }));
}
