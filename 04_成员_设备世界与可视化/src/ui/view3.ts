import { Kernel } from '../../../01_组长_架构与内核/src/core/kernel';
import type { MetricsSnapshot } from '../../../01_组长_架构与内核/src/core/types';
import { UI_POLICY_GROUP_IDS, getPolicyPreset } from '../../../03_成员_内存管理与寿命策略/src/core/policy';
import type { PolicyGroupId, PolicyPreset } from '../../../03_成员_内存管理与寿命策略/src/core/policy';
import type { ScenarioId } from '../world/scenario_types';
import { buildScenarioPlan, getScenarioName } from '../world/scenarios';
import {
  COMPARE_SCENARIO_IDS, SCENARIO_COMPARE_RULES, STANDARD_COMPARE_PRESETS,
  getStandardComparePreset, isComparableScenarioId, matchStandardPresetId, resolveCompareSelection,
  type ComparePresetSelectValue, type CompareScenarioId, type StandardComparePresetId,
} from './compare_presets';
import * as echarts from 'echarts/core';
import type { ECharts, EChartsCoreOption } from 'echarts/core';
import { LineChart } from 'echarts/charts';
import { GridComponent, LegendComponent, LegendScrollComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { INFRA_PAGE_COLORS, computePageCategory, drawMatrix } from './matrixCanvas';
import type { MatrixColorMode } from './matrixCanvas';
import {
  buildCsv, el, mustEl, saveTextContent, setText, showGlobalToast,
} from './native_api';
import type { SaveOutcome } from './native_api';

// 按需注册 ECharts 折线图、直角坐标系、提示框、可滚动图例与 Canvas 渲染器，显著缩减前端打包体积
echarts.use([LineChart, GridComponent, TooltipComponent, LegendComponent, LegendScrollComponent, CanvasRenderer]);

// 单个时间序列采样点结构：记录同一 tick 下左右两侧用于四张曲线图的核心指标原始数值
interface CompareSample {
  tick: number;
  leftFree: number;
  rightFree: number;
  leftRetained: number;
  rightRetained: number;
  leftAdmission: number;
  rightAdmission: number;
  leftOom: number;
  rightOom: number;
  leftCompleted: number;
  rightCompleted: number;
  leftSlab: number;
  rightSlab: number;
  leftStranded: number;
  rightStranded: number;
  leftMoved: number;
  rightMoved: number;
}

// 对比表指标行定义结构：声明行键名、中文标签、取值函数（free 为可选实时余量，禁止用 || 吞掉 0 值）、显示格式函数与差值格式函数
interface MetricRowDef {
  key: string;
  label: string;
  value: (m: MetricsSnapshot, free?: number) => number;
  format: (v: number) => string;
  formatDiff?: (d: number) => string;
}

// 曲线配色板（浅底高对比度）：左基准橙、右基准蓝、辅助序列紫与绿；任意同一张图内各序列颜色严格互不相同
const CHART_COLORS = {
  orange: '#D97706',
  blue: '#0284C7',
  purple: '#7C3AED',
  green: '#059669',
} as const;
const DURATION_TICKS = 20000;
const SAMPLE_STEP = 25;
const MAX_SAMPLES = 1000;

// 对比表 12 行指标定义：每行声明取值函数、左/右显示格式化函数以及差值（右-左）格式化函数
// 百分比类千分比字段的差值格式化：+0.00 个百分点（避免与整数差值混淆）
const permilleDiff = (d: number): string => `${d >= 0 ? '+' : ''}${(d / 10).toFixed(2)} 个百分点`;
const permilleFmt = (v: number): string => `${(v / 10).toFixed(1)}% (${Math.round(v)}‰)`;

// 实时对比表指标全集（20 项，全部取自 MetricsSnapshot 真实字段；行 ID v3-row-<key> 与导出 CSV 同步生成）
// 标签后缀标明方向：↑ 越高越好、↓ 越低越好；切换对照组时按左/右所属指标理解，不单凭方向判定优劣。
const METRIC_ROWS: readonly MetricRowDef[] = [
  // 用空值合并 ?? 严格区分 undefined 与合法数值 0，避免公共池真正耗尽到 0 时退回旧值掩盖归零瞬间
  { key: 'freePoolFrames', label: 'FreePool 剩余片（瞬时）', value: (m, free) => free ?? m.freePoolFrames, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'avgFreePoolPermille', label: '时间平均 FreePool 水位（越高空闲余量越足 ↑）', value: (m) => m.avgFreePoolPermille, format: permilleFmt, formatDiff: permilleDiff },
  { key: 'poolEmptyTimePermille', label: '公共池耗尽时间占比（G3 空闲在私有池，不计入公共池 ↓）', value: (m) => m.poolEmptyTimePermille, format: permilleFmt, formatDiff: permilleDiff },
  { key: 'admissionRatePermille', label: '准入率 admissionRatePermille（越高越好 ↑）', value: (m) => m.admissionRatePermille, format: permilleFmt, formatDiff: permilleDiff },
  { key: 'initialStarveCount', label: '初始饥饿次数 initialStarveCount（越低越好 ↓）', value: (m) => m.initialStarveCount, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'oomRejectCount', label: '累计 OOM 拒绝 oomRejectCount（越低越好 ↓）', value: (m) => m.oomRejectCount, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'blocksFreedCount', label: '正常释放块数 blocksFreedCount（配对吞吐基准）', value: (m) => m.blocksFreedCount, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'completedTaskCount', label: '完成任务数 / 完成批次（配对吞吐基准）', value: (m) => m.completedTaskCount, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'retainedPagePermille', label: '半满滞留页比例 retainedPagePermille（越低越好 ↓）', value: (m) => m.retainedPagePermille, format: permilleFmt, formatDiff: permilleDiff },
  { key: 'meanStrandedBytes', label: '时间平均滞留字节 meanStrandedBytes（越低越好 ↓）', value: (m) => m.meanStrandedBytes, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(Math.round(d)) },
  { key: 'strandedWastePermille', label: '时间平均滞留浪费占比 strandedWastePermille（↓）', value: (m) => m.strandedWastePermille, format: permilleFmt, formatDiff: permilleDiff },
  { key: 'sizeRoundingWasteBytes', label: '期末尺寸档取整浪费字节（越低越好 ↓）', value: (m) => m.sizeRoundingWasteBytes, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(Math.round(d)) },
  { key: 'strandedByteTicksPerFreedBlock', label: '单位释放块滞留代价（字节·tick，越低越好 ↓）', value: (m) => m.strandedByteTicksPerFreedBlock, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(Math.round(d)) },
  { key: 'slabPagesRecycled', label: 'Slab 整片归还次数 slabPagesRecycled（周转，越高越好 ↑）', value: (m) => m.slabPagesRecycled, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'pageRecycleCount', label: '物理片归还公共池次数 pageRecycleCount', value: (m) => m.pageRecycleCount, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'movedSlots', label: '合并腾空搬移槽数 movedSlots（搬移越少越省 ↓）', value: (m) => m.movedSlots, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'compactCpuTicksSpent', label: '整理 CPU 成本 compactCpuTicksSpent（↓）', value: (m) => m.compactCpuTicksSpent, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'contextSwitchCount', label: '内核切换次数 contextSwitchCount', value: (m) => m.contextSwitchCount, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'ultSwitchCount', label: '用户态切换次数 ultSwitchCount', value: (m) => m.ultSwitchCount, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'spawnPendingAtEnd', label: '期末未派生完成请求数 spawnPendingAtEnd（↓）', value: (m) => m.spawnPendingAtEnd, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
];

// 带符号整数格式化：先四舍五入消除浮点尾差，正数补 + 号，负数与 0 直接转字符串
function signedInt(v: number): string {
  const n = Math.round(v);
  return n > 0 ? `+${n}` : String(n);
}

export interface CompareConclusionResult {
  verdict: 'pending' | 'right' | 'left' | 'tie' | 'mixed';
  badgeText: string;
  summaryText: string;
}

export interface CompareConclusionResult {
  verdict: 'pending' | 'right' | 'left' | 'tie' | 'mixed';
  badgeText: string;
  scoreSummary: string;
  summaryText: string;
  dimensions: string[];
}

// 基于左右双实例全部 20 项 MetricsSnapshot 指标做六维度深层归因分析：
// 覆盖 1) 空间水位与公共池韧性(1-3)、2) 准入保障与隐性饥饿积压(4-6,20)、3) 业务吞吐配对基准(7-8)、
// 4) 全口径碎片与取整/锁定代价(9-13)、5) 页片回流与整理投入产出比(14-17)、6) 调度切换开销(18-19)。
export function buildCompareConclusion(params: {
  scenarioId: ScenarioId;
  tick: number;
  durationTicks: number;
  leftName: string;
  rightName: string;
  leftIsG3?: boolean;
  rightIsG3?: boolean;
  leftMetrics: MetricsSnapshot;
  rightMetrics: MetricsSnapshot;
}): CompareConclusionResult {
  const {
    scenarioId, tick, durationTicks, leftName, rightName,
    leftIsG3 = false, rightIsG3 = false, leftMetrics: l, rightMetrics: r,
  } = params;
  if (tick <= 0) {
    return {
      verdict: 'pending',
      badgeText: '等待开始对比',
      scoreSummary: '覆盖全部 20 项指标（6 大维度）',
      summaryText: '尚未推进仿真：点击顶部“▶ 开始对比”或“⏭ 单步 100”后，将联立全部 20 项指标给出六维度彻底归因结论。',
      dimensions: [],
    };
  }

  const dimensions: string[] = [];
  let winR = 0;
  let winL = 0;
  let tieDim = 0;
  let scoreR = 0;
  let scoreL = 0;

  // 维度 1（指标 1~3）：空间水位与公共池韧性
  const poolDiff = r.avgFreePoolPermille - l.avgFreePoolPermille;
  const emptyDiff = r.poolEmptyTimePermille - l.poolEmptyTimePermille;
  if (leftIsG3 !== rightIsG3) {
    const g3Side = leftIsG3 ? `左（${leftName}）` : `右（${rightName}）`;
    const poolSide = leftIsG3 ? `右（${rightName}）` : `左（${leftName}）`;
    const poolVal = leftIsG3 ? r.avgFreePoolPermille : l.avgFreePoolPermille;
    const poolEmpty = leftIsG3 ? r.poolEmptyTimePermille : l.poolEmptyTimePermille;
    if (leftIsG3) { winR += 1; scoreR += 1; } else { winL += 1; scoreL += 1; }
    dimensions.push(
      `① 空间水位[1-3]：${g3Side}采用固定配额隔离，空闲锁死在各区私有池无法跨区救济；${poolSide}公共池维持 ${(poolVal / 10).toFixed(1)}% 平均水位且枯竭占比仅 ${(poolEmpty / 10).toFixed(1)}%，全局弹性明显更强`,
    );
  } else if (Math.abs(poolDiff) >= 15 || Math.abs(emptyDiff) >= 10) {
    if (emptyDiff <= -10 || (Math.abs(emptyDiff) < 10 && poolDiff >= 15)) {
      winR += 1; scoreR += 1;
      dimensions.push(
        `① 空间水位[1-3]：右（${rightName}）公共池余量更充裕（平均水位 ${(r.avgFreePoolPermille / 10).toFixed(1)}% vs ${(l.avgFreePoolPermille / 10).toFixed(1)}%，枯竭 ${(r.poolEmptyTimePermille / 10).toFixed(1)}% vs ${(l.poolEmptyTimePermille / 10).toFixed(1)}%），高压抗缓冲能力更强`,
      );
    } else {
      winL += 1; scoreL += 1;
      dimensions.push(
        `① 空间水位[1-3]：左（${leftName}）平均空闲水位更高（${(l.avgFreePoolPermille / 10).toFixed(1)}% vs ${(r.avgFreePoolPermille / 10).toFixed(1)}%，枯竭 ${(l.poolEmptyTimePermille / 10).toFixed(1)}% vs ${(r.poolEmptyTimePermille / 10).toFixed(1)}%），瞬时余量 ${l.freePoolFrames} vs ${r.freePoolFrames} 片`,
      );
    }
  } else {
    tieDim += 1;
    dimensions.push(
      `① 空间水位[1-3]：双方公共池平均水位与枯竭占比接近（${(l.avgFreePoolPermille / 10).toFixed(1)}% vs ${(r.avgFreePoolPermille / 10).toFixed(1)}%），瞬时余量 ${l.freePoolFrames} vs ${r.freePoolFrames} 片`,
    );
  }

  // 维度 2（指标 4~6, 20）：准入保障、隐性饥饿与派生积压
  const admDiff = r.admissionRatePermille - l.admissionRatePermille;
  const oomDiff = r.oomRejectCount - l.oomRejectCount;
  const starveDiff = r.initialStarveCount - l.initialStarveCount;
  const pendingDiff = r.spawnPendingAtEnd - l.spawnPendingAtEnd;
  if (admDiff >= 5 || oomDiff <= -1 || starveDiff <= -10 || pendingDiff <= -1) {
    winR += 1; scoreR += 2;
    dimensions.push(
      `② 准入与防饥饿[4-6,20]：右（${rightName}）承接更稳健（准入 ${(r.admissionRatePermille / 10).toFixed(1)}% vs ${(l.admissionRatePermille / 10).toFixed(1)}%，OOM ${r.oomRejectCount} vs ${l.oomRejectCount}，初始饥饿 ${r.initialStarveCount} vs ${l.initialStarveCount}，期末积压 ${r.spawnPendingAtEnd} vs ${l.spawnPendingAtEnd}），避免了局部枯竭导致的请求退回与重试阻塞`,
    );
  } else if (admDiff <= -5 || oomDiff >= 1 || starveDiff >= 10 || pendingDiff >= 1) {
    winL += 1; scoreL += 2;
    dimensions.push(
      `② 准入与防饥饿[4-6,20]：左（${leftName}）准入与抗饥饿更优（准入 ${(l.admissionRatePermille / 10).toFixed(1)}% vs ${(r.admissionRatePermille / 10).toFixed(1)}%，OOM ${l.oomRejectCount} vs ${r.oomRejectCount}，初始饥饿 ${l.initialStarveCount} vs ${r.initialStarveCount}，期末积压 ${l.spawnPendingAtEnd} vs ${r.spawnPendingAtEnd}）`,
    );
  } else {
    tieDim += 1;
    dimensions.push(
      `② 准入与防饥饿[4-6,20]：双方均实现 ${(r.admissionRatePermille / 10).toFixed(1)}% 准入、${r.oomRejectCount} OOM、${r.initialStarveCount} 饥饿与 ${r.spawnPendingAtEnd} 积压，承接能力未出现分歧`,
    );
  }

  // 维度 3（指标 7~8）：业务吞吐与完成度（防止“少干活所以少碎片”的假象）
  const freedDiff = r.blocksFreedCount - l.blocksFreedCount;
  const taskDiff = r.completedTaskCount - l.completedTaskCount;
  const maxFreed = Math.max(1, l.blocksFreedCount, r.blocksFreedCount);
  if (Math.abs(freedDiff) / maxFreed >= 0.03 || Math.abs(taskDiff) >= 10) {
    if (freedDiff > 0 || (freedDiff === 0 && taskDiff > 0)) {
      winR += 1; scoreR += 1;
      dimensions.push(
        `③ 吞吐配对基准[7-8]：右方多完成 ${Math.max(0, freedDiff)} 个释放块（${r.blocksFreedCount} vs ${l.blocksFreedCount}）与 ${taskDiff >= 0 ? `+${taskDiff}` : taskDiff} 个任务，在更高实际吞吐下参与碎片对比，含金量更高`,
      );
    } else {
      winL += 1; scoreL += 1;
      dimensions.push(
        `③ 吞吐配对基准[7-8]：左方多完成 ${Math.max(0, -freedDiff)} 个释放块（${l.blocksFreedCount} vs ${r.blocksFreedCount}）与 ${-taskDiff >= 0 ? `+${-taskDiff}` : -taskDiff} 个任务，右方存在一定吞吐折损`,
      );
    }
  } else {
    tieDim += 1;
    dimensions.push(
      `③ 吞吐配对基准[7-8]：双方正常释放块数（${l.blocksFreedCount} vs ${r.blocksFreedCount}）与完成任务数（${l.completedTaskCount} vs ${r.completedTaskCount}）基本一致，处于严格公平同吞吐基线`,
    );
  }

  // 维度 4（指标 9~13）：全口径碎片、尺寸取整与单位释放块锁定代价
  const baseStranded = Math.max(1, l.meanStrandedBytes, r.meanStrandedBytes);
  const strandedGap = r.meanStrandedBytes - l.meanStrandedBytes;
  const retDiff = r.retainedPagePermille - l.retainedPagePermille;
  const unitDiff = r.strandedByteTicksPerFreedBlock - l.strandedByteTicksPerFreedBlock;
  const roundDiff = r.sizeRoundingWasteBytes - l.sizeRoundingWasteBytes;
  const fragScoreR = (strandedGap < 0 && Math.abs(strandedGap) / baseStranded >= 0.03 ? 2 : 0)
    + (retDiff <= -10 ? 1 : 0)
    + (unitDiff < 0 && Math.abs(unitDiff) / Math.max(1, l.strandedByteTicksPerFreedBlock, r.strandedByteTicksPerFreedBlock) >= 0.03 ? 1 : 0);
  const fragScoreL = (strandedGap > 0 && Math.abs(strandedGap) / baseStranded >= 0.03 ? 2 : 0)
    + (retDiff >= 10 ? 1 : 0)
    + (unitDiff > 0 && Math.abs(unitDiff) / Math.max(1, l.strandedByteTicksPerFreedBlock, r.strandedByteTicksPerFreedBlock) >= 0.03 ? 1 : 0);

  if (fragScoreR > fragScoreL) {
    winR += 1; scoreR += 2;
    const pct = ((l.meanStrandedBytes - r.meanStrandedBytes) / Math.max(1, l.meanStrandedBytes)) * 100;
    dimensions.push(
      `④ 抗碎片与锁定代价[9-13]：右（${rightName}）成功阻断长短寿混放卡死——平均滞留${pct > 0 ? `降低 ${pct.toFixed(1)}%` : '更优'}（${Math.round(r.meanStrandedBytes)} vs ${Math.round(l.meanStrandedBytes)} B，占比 ${(r.strandedWastePermille / 10).toFixed(1)}% vs ${(l.strandedWastePermille / 10).toFixed(1)}%），半满页 ${(r.retainedPagePermille / 10).toFixed(1)}% vs ${(l.retainedPagePermille / 10).toFixed(1)}%，单位释放块锁定代价 ${Math.round(r.strandedByteTicksPerFreedBlock)} vs ${Math.round(l.strandedByteTicksPerFreedBlock)} 字节·tick（取整浪费 ${r.sizeRoundingWasteBytes} vs ${l.sizeRoundingWasteBytes} B）`,
    );
  } else if (fragScoreL > fragScoreR) {
    winL += 1; scoreL += 2;
    const pct = ((r.meanStrandedBytes - l.meanStrandedBytes) / Math.max(1, r.meanStrandedBytes)) * 100;
    dimensions.push(
      `④ 抗碎片与锁定代价[9-13]：左（${leftName}）当前空间紧凑度占优（平均滞留低 ${Math.max(0, pct).toFixed(1)}%，${Math.round(l.meanStrandedBytes)} vs ${Math.round(r.meanStrandedBytes)} B，单位块代价 ${Math.round(l.strandedByteTicksPerFreedBlock)} vs ${Math.round(r.strandedByteTicksPerFreedBlock)} 字节·tick，半满页 ${(l.retainedPagePermille / 10).toFixed(1)}% vs ${(r.retainedPagePermille / 10).toFixed(1)}%，取整浪费 ${roundDiff >= 0 ? `${l.sizeRoundingWasteBytes} vs ${r.sizeRoundingWasteBytes}` : `${l.sizeRoundingWasteBytes} vs ${r.sizeRoundingWasteBytes}`} B）`,
    );
  } else {
    tieDim += 1;
    dimensions.push(
      `④ 抗碎片与锁定代价[9-13]：双方全口径滞留浪费相近（${Math.round(l.meanStrandedBytes)} vs ${Math.round(r.meanStrandedBytes)} B，单位块代价 ${Math.round(l.strandedByteTicksPerFreedBlock)} vs ${Math.round(r.strandedByteTicksPerFreedBlock)} 字节·tick）`,
    );
  }

  // 维度 5（指标 14~17）：页片周转回流与整理投入产出比
  const slabDiff = r.slabPagesRecycled - l.slabPagesRecycled;
  const pageRecDiff = r.pageRecycleCount - l.pageRecycleCount;
  if (slabDiff > 10 || pageRecDiff > 10) {
    winR += 1; scoreR += 1;
    const costText = r.movedSlots > l.movedSlots + 10
      ? `以 ${r.movedSlots} 槽搬移（${r.compactCpuTicksSpent} tick 整理 CPU）换取高频整片腾空与回流`
      : `几乎无额外整理代价（搬移 ${r.movedSlots} vs ${l.movedSlots} 槽，CPU ${r.compactCpuTicksSpent} vs ${l.compactCpuTicksSpent} tick）`;
    dimensions.push(
      `⑤ 周转与整理产出比[14-17]：右方整片归还（${r.slabPagesRecycled} vs ${l.slabPagesRecycled}）与物理片回流（${r.pageRecycleCount} vs ${l.pageRecycleCount}）更活跃，${costText}`,
    );
  } else if (slabDiff < -10 || pageRecDiff < -10) {
    winL += 1; scoreL += 1;
    const costText = l.movedSlots > r.movedSlots + 10
      ? `以 ${l.movedSlots} 槽搬移（${l.compactCpuTicksSpent} tick CPU）换取页片回收`
      : `整理开销更低（搬移 ${l.movedSlots} vs ${r.movedSlots} 槽）`;
    dimensions.push(
      `⑤ 周转与整理产出比[14-17]：左方整片归还（${l.slabPagesRecycled} vs ${r.slabPagesRecycled}）与物理片回流（${l.pageRecycleCount} vs ${r.pageRecycleCount}）更高，${costText}`,
    );
  } else {
    tieDim += 1;
    dimensions.push(
      `⑤ 周转与整理产出比[14-17]：双方 Slab 归还（${l.slabPagesRecycled} vs ${r.slabPagesRecycled}）、回流次数（${l.pageRecycleCount} vs ${r.pageRecycleCount}）及整理搬移（${l.movedSlots} vs ${r.movedSlots} 槽）接近`,
    );
  }

  // 维度 6（指标 18~19）：调度与上下文切换开销
  const ctxDiff = r.contextSwitchCount - l.contextSwitchCount;
  const ultDiff = r.ultSwitchCount - l.ultSwitchCount;
  const maxCtx = Math.max(1, l.contextSwitchCount, r.contextSwitchCount);
  if (Math.abs(ctxDiff) / maxCtx >= 0.05) {
    if (ctxDiff < 0) {
      winR += 1;
      dimensions.push(
        `⑥ 调度切换开销[18-19]：右方内核切换更少（${r.contextSwitchCount} vs ${l.contextSwitchCount}，用户态 ${r.ultSwitchCount} vs ${l.ultSwitchCount}），减少了阻塞重调度扰动`,
      );
    } else {
      winL += 1;
      dimensions.push(
        `⑥ 调度切换开销[18-19]：左方内核切换更少（${l.contextSwitchCount} vs ${r.contextSwitchCount}，用户态 ${l.ultSwitchCount} vs ${r.ultSwitchCount}）`,
      );
    }
  } else {
    tieDim += 1;
    dimensions.push(
      `⑥ 调度切换开销[18-19]：双方内核/用户态切换次数几乎一致（${l.contextSwitchCount}/${l.ultSwitchCount} vs ${r.contextSwitchCount}/${r.ultSwitchCount}），调度路径未引入额外抖动`,
    );
  }

  // 判定“空间效率”与“时间效率”两条主线，给出“时空效率双提升 / 空间效率提升 / 时间效率提升 / 时空权衡”等明确学术定性结论
  let spaceScoreR = 0;
  let spaceScoreL = 0;
  // 空间效率：平均滞留、半满页、水位/弹性、整片回流
  if (fragScoreR > fragScoreL) spaceScoreR += 2;
  else if (fragScoreL > fragScoreR) spaceScoreL += 2;
  if (slabDiff > 10 || pageRecDiff > 10) spaceScoreR += 1;
  else if (slabDiff < -10 || pageRecDiff < -10) spaceScoreL += 1;
  if (leftIsG3 !== rightIsG3) {
    if (leftIsG3) spaceScoreR += 1; else spaceScoreL += 1;
  } else if (poolDiff >= 15) spaceScoreR += 1;
  else if (poolDiff <= -15) spaceScoreL += 1;

  let timeScoreR = 0;
  let timeScoreL = 0;
  // 时间效率：准入/防饥饿排队耗时、单位生命周期吞吐、单位块时间锁定代价、整理 CPU 耗时与上下文切换
  if (admDiff >= 5 || oomDiff <= -1 || starveDiff <= -10 || pendingDiff <= -1) timeScoreR += 2;
  else if (admDiff <= -5 || oomDiff >= 1 || starveDiff >= 10 || pendingDiff >= 1) timeScoreL += 2;
  if (freedDiff / maxFreed >= 0.03 || taskDiff >= 10) timeScoreR += 1;
  else if (-freedDiff / maxFreed >= 0.03 || -taskDiff >= 10) timeScoreL += 1;
  if (unitDiff < 0 && Math.abs(unitDiff) / Math.max(1, l.strandedByteTicksPerFreedBlock, r.strandedByteTicksPerFreedBlock) >= 0.03) timeScoreR += 1;
  else if (unitDiff > 0 && Math.abs(unitDiff) / Math.max(1, l.strandedByteTicksPerFreedBlock, r.strandedByteTicksPerFreedBlock) >= 0.03) timeScoreL += 1;
  if (ctxDiff / maxCtx <= -0.05) timeScoreR += 1;
  else if (ctxDiff / maxCtx >= 0.05) timeScoreL += 1;
  // 若整理 CPU 开销显著更高但未在准入/吞吐/单位块时间上挣回优势，则计为时间成本扣分
  const compactDiff = r.compactCpuTicksSpent - l.compactCpuTicksSpent;
  if (compactDiff > 500 && timeScoreR <= timeScoreL) timeScoreL += 1;
  else if (compactDiff < -500 && timeScoreL <= timeScoreR) timeScoreR += 1;

  const spaceWinner: 'right' | 'left' | 'tie' = spaceScoreR > spaceScoreL ? 'right' : spaceScoreL > spaceScoreR ? 'left' : 'tie';
  const timeWinner: 'right' | 'left' | 'tie' = timeScoreR > timeScoreL ? 'right' : timeScoreL > timeScoreR ? 'left' : 'tie';

  let verdict: CompareConclusionResult['verdict'] = 'tie';
  let badgeText = '时空效率接近';
  let efficiencySummary = '双方在空间利用率与时间执行效率上总体接近';

  if (spaceWinner === 'right' && timeWinner === 'right') {
    verdict = 'right';
    badgeText = `时空效率双提升：右（${rightName}）`;
    efficiencySummary = `右（${rightName}）实现了【空间效率与时间效率双提升】：既降低了碎片滞留、加快整片页周转，又通过更少饥饿等待或更低的单位块锁定时间提升了整体运行效率`;
  } else if (spaceWinner === 'left' && timeWinner === 'left') {
    verdict = 'left';
    badgeText = `时空效率双提升：左（${leftName}）`;
    efficiencySummary = `左（${leftName}）实现了【空间效率与时间效率双提升】：空间紧凑度与时间吞吐表现均优于右方`;
  } else if (spaceWinner === 'right' && timeWinner === 'tie') {
    verdict = 'right';
    badgeText = `提升空间效率：右（${rightName}）`;
    efficiencySummary = compactDiff > 20
      ? `右（${rightName}）显著【提升了空间效率】（更低滞留与更高页片周转），仅付出少量整理 CPU 时间（${r.compactCpuTicksSpent} tick），属于以微小时空整理换取高空间利用率`
      : `右（${rightName}）显著【提升了空间效率】，同时未引入额外时间开销`;
  } else if (spaceWinner === 'left' && timeWinner === 'tie') {
    verdict = 'left';
    badgeText = `提升空间效率：左（${leftName}）`;
    efficiencySummary = `左（${leftName}）在当前负载下【提升了空间效率】（更低平均滞留与更紧凑页复用），时间开销与右方持平`;
  } else if (timeWinner === 'right' && spaceWinner === 'tie') {
    verdict = 'right';
    badgeText = `提升时间效率：右（${rightName}）`;
    efficiencySummary = `右（${rightName}）显著【提升了时间效率】（更少饥饿阻塞、更高吞吐或更低单位块锁定时间），双方空间占用接近`;
  } else if (timeWinner === 'left' && spaceWinner === 'tie') {
    verdict = 'left';
    badgeText = `提升时间效率：左（${leftName}）`;
    efficiencySummary = `左（${leftName}）显著【提升了时间效率】（更少等待/整理耗时或更高吞吐），双方空间占用接近`;
  } else if (spaceWinner === 'right' && timeWinner === 'left') {
    verdict = 'mixed';
    badgeText = '空间↑ 时间↓（典型时空权衡）';
    efficiencySummary = `右（${rightName}）【提升了空间效率】（抗碎片与页周转更强），左（${leftName}）【时间效率占优】（更少整理/切换耗时），呈现典型的“时间换空间”权衡`;
  } else if (spaceWinner === 'left' && timeWinner === 'right') {
    verdict = 'mixed';
    badgeText = '时间↑ 空间↓（典型时空权衡）';
    efficiencySummary = `右（${rightName}）【提升了时间效率】（准入/吞吐/低阻塞更强），左（${leftName}）【空间效率占优】（滞留浪费更低），呈现典型的“空间换时间”权衡`;
  }

  const stageLabel = tick >= durationTicks ? '全程 20 项全量结论' : '阶段 20 项全量结论';
  const scoreSummary = `6 大维度（20 项指标）：右占优 ${winR} 维 · 左占优 ${winL} 维 · 持平 ${tieDim} 维`;

  return {
    verdict,
    badgeText,
    scoreSummary,
    summaryText: `${stageLabel}（${scenarioId} · ${tick}/${durationTicks}t）：${efficiencySummary}。`,
    dimensions,
  };
}

// 对比实例侧别角色：baseline 仅列传统/普通对照算法，ours 仅列我们自研的寿命聚簇方案及其消融变体
export type CompareSideRole = 'baseline' | 'ours';

// 视图三左右策略分组清单：保证普通对照算法与自研新算法严格分列且互不重叠
export interface View3PolicyPartition {
  baselineClassic: PolicyPreset[];
  baselineControl: PolicyPreset[];
  oursPrimary: PolicyPreset[];
  oursAblations: PolicyPreset[];
}

// 经典分配算法在左侧下拉中的优先展示顺序：把教材普通分配算法聚在一起便于快速切换对照
const CLASSIC_BASELINE_ORDER: readonly PolicyGroupId[] = ['G1_FF', 'G2_BF', 'C1_NF', 'C2_WF', 'C3_QF'];

// 按策略物理机制与归属将 UI_POLICY_GROUP_IDS 严格拆分为“普通对照”和“自研新算法”两组；
// 经典普通算法按 CLASSIC_BASELINE_ORDER 排序在前。
export function partitionView3Policies(): View3PolicyPartition {
  const allPresets = UI_POLICY_GROUP_IDS.map((id) => getPolicyPreset(id));
  const baselineAll = allPresets.filter((p) => p.poolMode !== 'LIFETIME_ZONES');
  const oursAll = allPresets.filter((p) => p.poolMode === 'LIFETIME_ZONES');

  const classicRank = new Map<PolicyGroupId, number>(CLASSIC_BASELINE_ORDER.map((id, idx) => [id, idx]));
  const baselineClassic = baselineAll
    .filter((p) => classicRank.has(p.groupId))
    .sort((a, b) => (classicRank.get(a.groupId) ?? 99) - (classicRank.get(b.groupId) ?? 99));
  const baselineControl = baselineAll.filter((p) => !classicRank.has(p.groupId));

  const oursPrimary = oursAll.filter((p) => p.groupId === 'G4_OURS');
  const oursAblations = oursAll.filter((p) => p.groupId !== 'G4_OURS');
  return { baselineClassic, baselineControl, oursPrimary, oursAblations };
}

// 按给定对比场景，将左右两侧全部候选算法分成“当前场景可比”和“当前场景无对比意义”两档，
// 确保所有策略都留在下拉列表中可见可选，同时明确标注哪些组合选后会被仲裁回退。
export function partitionView3PoliciesForScenario(scenarioId: CompareScenarioId): {
  comparableBaselines: PolicyPreset[];
  nonComparableBaselines: PolicyPreset[];
  comparableOurs: PolicyPreset[];
  nonComparableOurs: PolicyPreset[];
} {
  const rule = SCENARIO_COMPARE_RULES[scenarioId];
  const basePart = partitionView3Policies();
  const orderedBaselines = [...basePart.baselineClassic, ...basePart.baselineControl];
  const orderedOurs = [...basePart.oursPrimary, ...basePart.oursAblations];
  return {
    comparableBaselines: orderedBaselines.filter((p) => rule.allowedBaselines.includes(p.groupId)),
    nonComparableBaselines: orderedBaselines.filter((p) => !rule.allowedBaselines.includes(p.groupId)),
    comparableOurs: orderedOurs.filter((p) => rule.allowedOurs.includes(p.groupId)),
    nonComparableOurs: orderedOurs.filter((p) => !rule.allowedOurs.includes(p.groupId)),
  };
}

// 渲染单条策略 <option>：value 保持完整策略组编号；教学基线/先知与“当前场景无对比意义”均附明确可见标注
function renderPolicyOption(p: PolicyPreset, comparable = true): string {
  const notes: string[] = [];
  if (p.groupId === 'C1_NF' || p.groupId === 'C2_WF' || p.groupId === 'C3_QF') {
    notes.push('教学基线·不计入77局矩阵');
  } else if (p.groupId === 'G5_ORACLE') {
    notes.push('离线先知参考');
  }
  if (!comparable) {
    notes.push('当前场景无对比意义');
  }
  const suffix = notes.length > 0 ? `（${notes.join('·')}）` : '';
  return `<option value="${p.groupId}" title="${p.label}${comparable ? '' : '（当前场景无对比意义，选后将按固有方案回退）'}">${p.shortLabel} · ${p.groupId}${suffix}</option>`;
}

// 渲染带 <optgroup> 分组标题的选项片段；分组为空时省略外层标签避免空分组占位
function renderOptgroup(label: string, presets: readonly PolicyPreset[], comparable = true): string {
  if (presets.length === 0) return '';
  return `<optgroup label="${label}">${presets.map((p) => renderPolicyOption(p, comparable)).join('')}</optgroup>`;
}

// 按对比侧别生成策略下拉框 HTML：默认左侧只含普通/传统对照算法，右侧只含我们新做的寿命感知方案；
// 提供 scenarioId 时同时保留全部候选策略，但分两组明确标出“当前场景可比”与“无对比意义（选后回退固有方案）”。
export function policyOptionsHtml(role: CompareSideRole, scenarioId?: CompareScenarioId): string {
  if (scenarioId) {
    const scPart = partitionView3PoliciesForScenario(scenarioId);
    if (role === 'baseline') {
      return (
        renderOptgroup('当前场景可比对照（可选自由微调）', scPart.comparableBaselines, true)
        + renderOptgroup('当前场景无对比意义（选后回退固有方案）', scPart.nonComparableBaselines, false)
      );
    }
    return (
      renderOptgroup('本场景适用方案（可选自由微调）', scPart.comparableOurs, true)
      + renderOptgroup('当前场景无对比意义（选后回退固有方案）', scPart.nonComparableOurs, false)
    );
  }
  const part = partitionView3Policies();
  if (role === 'baseline') {
    return (
      renderOptgroup('经典普通分配算法', part.baselineClassic, true)
      + renderOptgroup('静态分区与站点对照', part.baselineControl, true)
    );
  }
  return (
    renderOptgroup('自研核心方案', part.oursPrimary, true)
    + renderOptgroup('本方案机制消融变体', part.oursAblations, true)
  );
}

// 生成标准固化对比方案下拉框 HTML（toolbar 简短版 / modal 完整版），统一附带官方场景全称消除简称歧义
function comparePresetOptionsHtml(detailed = false): string {
  const items = STANDARD_COMPARE_PRESETS.map((p, idx) => {
    const fullScenario = scenarioLabel(p.scenarioId);
    const shortScenarioRest = fullScenario.replace(/^S\d+\s+/, '');
    const theme = p.shortLabel.replace(/^固有\s*\d+[：:]\s*S\d+\s*/, '');
    const text = detailed
      ? `固有方案 ${idx + 1} · ${fullScenario}（${p.baselinePolicy} vs ${p.oursPolicy} · ${theme}）`
      : `${p.shortLabel}（${shortScenarioRest}）`;
    return `<option value="${p.id}" title="${fullScenario}：${p.rationale}">${text}</option>`;
  }).join('');
  // 工具栏的 custom 仅作“当前生效自定义组合”的状态指示（disabled 防手动误点后弹回固有方案）；自主微调统一从“⚙ 自主微调”按钮进入。
  const customOption = detailed
    ? '<option value="custom">自主微调（手动调整下方场景与策略参数）</option>'
    : '<option value="custom" disabled title="当前为自定义组合；请点击右侧“⚙ 自主微调”按钮修改">自定义组合（当前生效）</option>';
  return `${items}${customOption}`;
}

// 生成场景下拉框显示文字：剥掉名称开头重复的编号与前导冒号空格后，拼成“编号 名称”格式
function scenarioLabel(id: ScenarioId): string {
  const raw = getScenarioName(id);
  const rest = raw.startsWith(id) ? raw.slice(id.length).replace(/^[：:\s]+/, '') : raw;
  return `${id} ${rest || raw}`;
}

// 视图三精简骨架：单行对比工具栏 + 左右迷你矩阵卡 + 标签切换（曲线图 / 12 项对比表）；
// 策略与场景种子配置收纳到 #v3-settings-modal 弹窗中。
export const VIEW3_HTML = `
  <div class="v3-toolbar panel">
    <span id="v3-cfg-summary" class="cfg-summary-pill mono">G1_FF vs G4_OURS · S2 · seed=42</span>
    <span id="v3-active-pair-label" class="muted" style="font-size:12px;font-weight:600">当前生效：左 G1 FF vs 右 G4 本方案</span>
    <select id="view3-compare-preset" data-testid="view3-compare-preset" aria-label="一键选择固有对比方案">${comparePresetOptionsHtml(false)}</select>
    <button id="btn-open-v3-settings" type="button" class="primary">⚙ 自主微调</button>
    <button id="btn-swap" data-testid="btn-swap">⇄ 互换</button>
    <span class="toolbar-sep"></span>
    <button id="btn-v3-run" data-testid="btn-v3-run">▶ 开始对比</button>
    <button id="btn-v3-step" data-testid="btn-v3-step">⏭ 单步 100</button>
    <button id="btn-v3-speed" type="button" title="切换自动对比推进速度（1x / 3x / 10x）">⚡ 1x</button>
    <button id="btn-export-csv" data-testid="btn-export-csv" class="primary">导出 CSV</button>
    <span id="v3-export-status" class="muted" style="font-size:11px;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></span>
    <span class="clock-chip" id="v3-progress">tick <strong id="v3-tick">0</strong> / <span id="v3-duration-total">${DURATION_TICKS}</span></span>
  </div>

  <div class="view-scroll">
    <div class="v3-matrices-grid">
      <section class="panel v3-matrix-card" id="v3-left-card">
        <div class="v3-mini-wrap">
          <canvas id="v3-left-matrix" data-testid="v3-left-matrix" width="136" height="136" style="width:136px;height:136px"></canvas>
        </div>
        <div class="v3-mini-info">
          <div class="v3-mini-title" id="v3-left-title">左侧 G1_FF</div>
          <div class="v3-mini-sub" id="v3-left-sub">—</div>
        </div>
      </section>
      <section class="panel v3-matrix-card" id="v3-right-card">
        <div class="v3-mini-wrap">
          <canvas id="v3-right-matrix" data-testid="v3-right-matrix" width="136" height="136" style="width:136px;height:136px"></canvas>
        </div>
        <div class="v3-mini-info">
          <div class="v3-mini-title" id="v3-right-title">右侧 G4_OURS</div>
          <div class="v3-mini-sub" id="v3-right-sub">—</div>
        </div>
      </section>
    </div>
    <div class="v3-matrix-legend-bar" style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 12px;padding:4px 8px;margin-bottom:6px;font-size:11px">
      <div id="v3-matrix-legend-text" class="muted" style="display:inline-flex;flex-wrap:wrap;align-items:center;gap:4px 10px;line-height:1.4"></div>
      <label style="display:inline-flex;align-items:center;gap:4px">
        <span class="muted">小矩阵染色</span>
        <select id="v3-matrix-color-mode" title="切换左右小矩阵染色口径（仅改变颜色显示，不改变任何分配）" style="font-size:11px;padding:1px 4px;border-radius:4px">
          <option value="usage" selected>业务寿命 vs 基础设施</option>
          <option value="zone">仅按寿命区归属</option>
        </select>
      </label>
    </div>

    <div class="panel v3-main-panel">
      <div class="panel-header compact">
        <div class="subtab-bar inline">
          <button id="tab-v3-charts" type="button" class="subtab-btn active">实时对比曲线（4 图）</button>
          <button id="tab-v3-table" type="button" class="subtab-btn">指标对比明细表（20 项）</button>
        </div>
        <span id="v3-charts-hint" class="muted" style="font-size:11px">点击图例可显隐曲线 · 严格同源整数 tick</span>
      </div>

      <div id="v3-pane-charts" class="v3-charts-grid">
        <section class="panel chart-card">
          <div class="panel-header compact"><h2>① Slab 整片归还次数（周转 ↑）</h2><span class="muted" style="font-size:11px">越高说明越早腾空整页归还公共池</span></div>
          <div class="chart-canvas-wrap"><div id="v3-chart-1" data-testid="v3-chart-1" class="echarts-host"></div></div>
          <div id="v3-legend-1" class="chart-legend"></div>
        </section>
        <section class="panel chart-card">
          <div class="panel-header compact"><h2>② 半满滞留页比例（碎片 ↓）</h2><span class="muted" style="font-size:11px">自适应纵轴 · 越低越少半满卡死页</span></div>
          <div class="chart-canvas-wrap"><div id="v3-chart-2" data-testid="v3-chart-2" class="echarts-host"></div></div>
          <div id="v3-legend-2" class="chart-legend"></div>
        </section>
        <section class="panel chart-card">
          <div class="panel-header compact"><h2>③ 时间平均滞留字节（浪费 ↓）</h2><span class="muted" style="font-size:11px">meanStrandedBytes · 越低碎片浪费越少</span></div>
          <div class="chart-canvas-wrap"><div id="v3-chart-3" data-testid="v3-chart-3" class="echarts-host"></div></div>
          <div id="v3-legend-3" class="chart-legend"></div>
        </section>
        <section class="panel chart-card">
          <div class="panel-header compact"><h2>④ 主动合并搬移 & OOM 拒绝</h2><span class="muted" style="font-size:11px">实线=合并搬移(左轴↑) · 虚线=OOM(右轴↓)</span></div>
          <div class="chart-canvas-wrap"><div id="v3-chart-4" data-testid="v3-chart-4" class="echarts-host"></div></div>
          <div id="v3-legend-4" class="chart-legend"></div>
        </section>
      </div>

      <div id="v3-pane-table" class="v3-table-card" hidden>
        <div class="table-wrap">
          <table class="data-table" id="v3-compare-table" data-testid="v3-compare-table">
            <thead>
              <tr>
                <th>指标</th>
                <th id="v3-th-left">左侧</th>
                <th id="v3-th-right">右侧</th>
                <th>差值（右-左）</th>
                <th>相对变化 %</th>
              </tr>
            </thead>
            <tbody id="v3-table-body"></tbody>
          </table>
        </div>
      </div>
    </div>

    <section class="panel v3-conclusion-card" id="v3-conclusion-card" data-testid="v3-conclusion-card" data-verdict="pending" data-expanded="false">
      <div class="v3-conclusion-head">
        <span id="v3-conclusion-badge" class="v3-conclusion-badge">等待开始对比</span>
        <span id="v3-conclusion-score" class="v3-conclusion-score">覆盖 20 项指标</span>
        <span id="v3-conclusion-text" class="v3-conclusion-text" title="">尚未推进仿真：点击顶部“▶ 开始对比”或“⏭ 单步 100”后，将联立全部 20 项指标给出六维度归因结论。</span>
        <button id="btn-v3-toggle-dims" type="button" class="v3-conclusion-toggle" hidden>▾ 展开六维详情</button>
      </div>
      <div id="v3-conclusion-dims" class="v3-conclusion-dims" hidden></div>
    </section>
  </div>

  <!-- 视图三对比参数设置弹窗 -->
  <div id="v3-settings-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="v3-settings-title" hidden>
    <div class="modal-card settings-modal-card">
      <div class="modal-header">
        <h3 id="v3-settings-title">对比实验参数设置</h3>
        <button id="btn-close-v3-settings" class="modal-close" type="button" aria-label="关闭对比设置">×</button>
      </div>
      <div class="modal-body">
        <label class="settings-field settings-preset-row">
          <span>固有标准对照方案（一键套用；自主微调若不可比将自动回退）</span>
          <select id="view3-modal-preset" data-testid="view3-modal-preset" aria-label="弹窗内固有对比方案">${comparePresetOptionsHtml(true)}</select>
        </label>
        <div class="settings-grid">
          <label class="settings-field">
            <span id="v3-left-policy-label">左实例策略（普通对照算法）</span>
            <select id="view3-left-policy" data-testid="view3-left-policy" aria-label="左侧对比策略">${policyOptionsHtml('baseline', 'S2')}</select>
          </label>
          <label class="settings-field">
            <span id="v3-right-policy-label">右实例策略（自研新算法）</span>
            <select id="view3-right-policy" data-testid="view3-right-policy" aria-label="右侧对比策略">${policyOptionsHtml('ours', 'S2')}</select>
          </label>
          <label class="settings-field">
            <span>对比场景</span>
            <select id="view3-scenario" data-testid="view3-scenario" aria-label="视图三对比场景">
              <optgroup label="内存分配对比场景">
                ${COMPARE_SCENARIO_IDS.map((id) => `<option value="${id}">${scenarioLabel(id)}</option>`).join('')}
              </optgroup>
              <optgroup label="其他系统场景（无内存对比意义·选后回退）">
                <option value="S3">${scenarioLabel('S3')}（无内存对比意义）</option>
              </optgroup>
            </select>
          </label>
          <label class="settings-field">
            <span>随机种子</span>
            <input id="view3-seed" data-testid="view3-seed" type="number" min="0" step="1" value="42" aria-label="视图三随机种子" />
          </label>
          <label class="settings-field">
            <span>仿真总时长 (tick)</span>
            <input id="view3-duration" data-testid="view3-duration" type="number" min="1000" max="200000" step="2000" value="${DURATION_TICKS}" aria-label="视图三仿真总时长" />
          </label>
          <label class="settings-field">
            <span>快捷时长预设</span>
            <select id="view3-duration-preset" aria-label="快捷时长预设">
              <option value="10000">10,000 tick（快速预览）</option>
              <option value="20000" selected>20,000 tick（标准实验）</option>
              <option value="40000">40,000 tick（双倍观察）</option>
              <option value="60000">60,000 tick（长周期学习）</option>
              <option value="100000">100,000 tick（超长演化）</option>
              <option value="custom">自定义数值…</option>
            </select>
          </label>
        </div>
        <div id="v3-rule-note" class="settings-rule-note"></div>
        <div class="modal-footer-actions">
          <button id="btn-v3-reset" data-testid="btn-v3-reset">加载并复位</button>
          <button id="btn-done-v3-settings" type="button" class="primary">完成</button>
        </div>
      </div>
    </div>

    <section class="panel v3-conclusion-card" id="v3-conclusion-card" data-testid="v3-conclusion-card" data-verdict="pending" data-expanded="false">
      <div class="v3-conclusion-head">
        <span id="v3-conclusion-badge" class="v3-conclusion-badge">等待开始对比</span>
        <span id="v3-conclusion-score" class="v3-conclusion-score">覆盖 20 项指标</span>
        <span id="v3-conclusion-text" class="v3-conclusion-text" title="">尚未推进仿真：点击顶部“▶ 开始对比”或“⏭ 单步 100”后，将联立全部 20 项指标给出六维度归因结论。</span>
        <button id="btn-v3-toggle-dims" type="button" class="v3-conclusion-toggle" hidden>▾ 展开六维详情</button>
      </div>
      <div id="v3-conclusion-dims" class="v3-conclusion-dims" hidden></div>
    </section>
  </div>
`;

export class CompareView {
  leftKernel!: Kernel;
  rightKernel!: Kernel;
  // 小矩阵默认采用“业务寿命 vs 基础设施”口径，与视图一默认口径保持一致（纯展示层）。
  private v3MatrixColorMode: MatrixColorMode = 'usage';
  private v3CatCache: { key: string; left: Uint8Array; right: Uint8Array } | null = null;
  // 当前对比场景编号（默认 S2）、随机种子（默认 42）与本次计划允许运行的总 tick 时长
  private scenarioId: ScenarioId = 'S2';
  private seed = 42;
  private durationTicks = DURATION_TICKS;
  // 自动对比运行开关（默认暂停，等待点击“▶ 开始对比”后再推进）、推进倍率（1x/3x/10x）与帧步进时间欠账累加器
  private v3Running = false;
  private speedMultiplier: 1 | 3 | 10 = 1;
  private tickDebt = 0;
  // 历史时间序列采样数组与上次采样所在 tick（初始取极小负数保证 t=0 采样必被记录）
  private samples: CompareSample[] = [];
  private lastSampleTick = -10000;
  // 帧计数器与上次刷新指标面板、图表的时间戳（初始负值确保首帧立即刷新一次）
  private frameNo = 0;
  private lastUiTs = -10000;
  private lastChartTs = -10000;
  // 缓存对比表每行的四个数据单元格引用与图例数值文本节点引用，避免每次刷新重复查询 DOM
  private tableRowNodes = new Map<string, { left: HTMLElement; right: HTMLElement; diff: HTMLElement; rel: HTMLElement }>();
  private legendNodes = new Map<string, { value: HTMLElement; base: string }>();
  // ECharts 实例缓存（四张图各一个）与下次绘制是否强制全量重置标志（全量重置才清空图例显隐状态）
  private charts: ECharts[] = [];
  private chartsResizeObserver: ResizeObserver | null = null;
  private resizeRafId = 0;
  private chartsNeedFullReset = true;
  // 左右侧策略角色是否已通过“互换”按钮对调：false 时左普通对照/右自研新算法，true 时对调
  private sidesSwapped = false;
  // 最近一次有效/激活的标准固化方案（当用户自主微调挑出无可比性组合时，按该标准或目标场景固有方案回退）
  private activePresetId: StandardComparePresetId = 'exp_h1_interleave';
  // 已生效的对比参数快照：用于弹窗“×/遮罩/Esc”取消回滚，以及“完成”判断是否需要重跑重载
  private committedSettings: {
    scenarioId: CompareScenarioId;
    baselinePolicy: PolicyGroupId;
    oursPolicy: PolicyGroupId;
    seed: number;
    durationTicks: number;
    sidesSwapped: boolean;
    presetValue: ComparePresetSelectValue;
    activePresetId: StandardComparePresetId;
  } | null = null;
  private modalDraftDirty = false;
  private conclusionDimsExpanded = false;

  constructor(readonly root: HTMLElement) {
    // 注入模板并按默认固有方案 1（S2：G1_FF vs G4_OURS）完成首帧装载
    root.innerHTML = VIEW3_HTML;
    this.syncDropdownsForScenario('S2', 'G1_FF', 'G4_OURS', 'exp_h1_interleave');
    // 依次构建指标表骨架、绑定工具栏交互事件，并立即装载默认对比双实例
    this.buildTableSkeleton();
    this.bindEvents();
    this.reloadCompare(true);
  }

  // 按当前场景可比性规则刷新左右下拉框选项集合，并同步标签文本与预设下拉高亮状态；
  // modalOnly=true 时仅更新弹窗内控件与预演提示，不改工具栏状态。
  private syncDropdownsForScenario(
    scenarioId: CompareScenarioId,
    baselinePolicy: PolicyGroupId,
    oursPolicy: PolicyGroupId,
    presetValue: ComparePresetSelectValue,
    noteOverride?: { state: 'info' | 'warning'; text: string },
    modalOnly = false,
  ): void {
    const l = mustEl<HTMLSelectElement>('view3-left-policy');
    const r = mustEl<HTMLSelectElement>('view3-right-policy');
    const leftRole: CompareSideRole = this.sidesSwapped ? 'ours' : 'baseline';
    const rightRole: CompareSideRole = this.sidesSwapped ? 'baseline' : 'ours';
    l.innerHTML = policyOptionsHtml(leftRole, scenarioId);
    r.innerHTML = policyOptionsHtml(rightRole, scenarioId);
    setText(mustEl('v3-left-policy-label'), this.sidesSwapped ? '左实例策略（自研新算法）' : '左实例策略（普通对照算法）');
    setText(mustEl('v3-right-policy-label'), this.sidesSwapped ? '右实例策略（普通对照算法）' : '右实例策略（自研新算法）');
    l.value = this.sidesSwapped ? oursPolicy : baselinePolicy;
    r.value = this.sidesSwapped ? baselinePolicy : oursPolicy;
    mustEl<HTMLSelectElement>('view3-scenario').value = scenarioId;
    mustEl<HTMLSelectElement>('view3-modal-preset').value = presetValue;
    if (!modalOnly) {
      mustEl<HTMLSelectElement>('view3-compare-preset').value = presetValue;
      if (presetValue !== 'custom') this.activePresetId = presetValue;
    }
    const ruleNote = mustEl('v3-rule-note');
    ruleNote.dataset.state = noteOverride?.state ?? 'info';
    setText(ruleNote, noteOverride?.text ?? SCENARIO_COMPARE_RULES[scenarioId].ruleNotice);
  }

  // 弹窗草稿预演：只用 resolveCompareSelection 计算可比性并刷新 #v3-rule-note 与弹窗预设指示，
  // 绝不篡改用户正在编辑的场景/左策略/右策略草稿值，不改 sidesSwapped 实例状态，也不重载后台双内核。
  private previewModalDraft(): void {
    this.modalDraftDirty = true;
    const rawLeft = (mustEl<HTMLSelectElement>('view3-left-policy').value || (this.sidesSwapped ? 'G4_OURS' : 'G1_FF')) as PolicyGroupId;
    const rawRight = (mustEl<HTMLSelectElement>('view3-right-policy').value || (this.sidesSwapped ? 'G1_FF' : 'G4_OURS')) as PolicyGroupId;
    const baselineCandidate = this.sidesSwapped ? rawRight : rawLeft;
    const oursCandidate = this.sidesSwapped ? rawLeft : rawRight;
    const rawScenario = mustEl<HTMLSelectElement>('view3-scenario').value || 'S2';
    const durRaw = Number.parseInt(mustEl<HTMLInputElement>('view3-duration').value, 10);
    const durationTicks = Number.isFinite(durRaw) ? durRaw : DURATION_TICKS;

    const resolved = resolveCompareSelection({
      scenarioId: rawScenario,
      baselinePolicy: baselineCandidate,
      oursPolicy: oursCandidate,
      durationTicks,
      fallbackPresetId: this.activePresetId,
    });

    // 切场景时仅按新场景刷新策略下拉的“可比/无对比意义”分组标注，原草稿选中值原样保留
    if (isComparableScenarioId(rawScenario)) {
      const lSel = mustEl<HTMLSelectElement>('view3-left-policy');
      const rSel = mustEl<HTMLSelectElement>('view3-right-policy');
      lSel.innerHTML = policyOptionsHtml(this.sidesSwapped ? 'ours' : 'baseline', rawScenario);
      rSel.innerHTML = policyOptionsHtml(this.sidesSwapped ? 'baseline' : 'ours', rawScenario);
      lSel.value = rawLeft;
      rSel.value = rawRight;
    }

    // 弹窗预设下拉仅作“草稿是否恰好等于某固有方案”的指示（不改动场景与策略草稿值本身）
    const draftMatchedPreset = isComparableScenarioId(rawScenario)
      ? matchStandardPresetId(rawScenario, baselineCandidate, oursCandidate)
      : null;
    mustEl<HTMLSelectElement>('view3-modal-preset').value = draftMatchedPreset ?? 'custom';

    const ruleNote = mustEl('v3-rule-note');
    if (resolved.usedFallback) {
      const preset = getStandardComparePreset(resolved.presetValue as StandardComparePresetId);
      ruleNote.dataset.state = 'warning';
      setText(
        ruleNote,
        `当前草稿不可比：${resolved.fallbackReason ?? ''}。已保留您选择的下拉值不变，可继续自行调整；若点击“加载并复位”或“完成”，将回退按「${preset.shortLabel}」（${resolved.baselinePolicy} vs ${resolved.oursPolicy}）运行；点击“×”或按 Esc 放弃修改。`,
      );
      return;
    }

    const presetKind = resolved.presetValue === 'custom'
      ? '自主微调组合'
      : `对应「${getStandardComparePreset(resolved.presetValue as StandardComparePresetId).shortLabel}」`;
    ruleNote.dataset.state = 'info';
    setText(
      ruleNote,
      `预览（尚未生效）：当前草稿可比，属${presetKind}。点击“加载并复位”或“完成”后将按 场景 ${resolved.scenarioId} · 左 ${rawLeft} vs 右 ${rawRight}（${resolved.durationTicks}t）运行；点击“×”可取消修改。`,
    );
  }

  // 取消弹窗编辑：丢弃草稿并把控件恢复为当前已生效运行的参数快照
  private restoreCommittedSettingsToModal(): void {
    const snap = this.committedSettings;
    if (!snap) return;
    this.sidesSwapped = snap.sidesSwapped;
    this.activePresetId = snap.activePresetId;
    mustEl<HTMLInputElement>('view3-seed').value = String(snap.seed);
    mustEl<HTMLInputElement>('view3-duration').value = String(snap.durationTicks);
    const durPresetEl = mustEl<HTMLSelectElement>('view3-duration-preset');
    durPresetEl.value = Array.from(durPresetEl.options).some((o) => o.value === String(snap.durationTicks))
      ? String(snap.durationTicks)
      : 'custom';
    this.syncDropdownsForScenario(
      snap.scenarioId,
      snap.baselinePolicy,
      snap.oursPolicy,
      snap.presetValue,
    );
    this.modalDraftDirty = false;
  }

  // 一键应用选中的标准固化对比方案（重置互换态并加载固化推荐场景/策略组合）
  private applyStandardPreset(presetId: StandardComparePresetId): void {
    const preset = getStandardComparePreset(presetId);
    this.activePresetId = preset.id;
    this.sidesSwapped = false;
    mustEl<HTMLInputElement>('view3-duration').value = String(preset.recommendedTicks);
    this.syncDropdownsForScenario(preset.scenarioId, preset.baselinePolicy, preset.oursPolicy, preset.id);
    this.reloadCompare();
  }

  // 按 METRIC_ROWS 一次性创建对比表全部指标行骨架，缓存四个数据单元格节点以便后续只改文本不重排 DOM
  private buildTableSkeleton(): void {
    const tbody = mustEl('v3-table-body');
    for (const def of METRIC_ROWS) {
      const tr = el('tr');
      tr.id = `v3-row-${def.key}`;
      tr.dataset.metricKey = def.key;
      tr.appendChild(el('td', '', def.label));
      const left = el('td', 'mono');
      const right = el('td', 'mono');
      const diff = el('td', 'mono');
      const rel = el('td', 'mono');
      // 为左值、右值、差值、相对变化四个单元格分配规则 id，挂入行尾并登记到节点缓存 Map
      left.id = `v3-${def.key}-left`;
      right.id = `v3-${def.key}-right`;
      diff.id = `v3-${def.key}-diff`;
      rel.id = `v3-${def.key}-rel`;
      tr.append(left, right, diff, rel);
      tbody.appendChild(tr);
      this.tableRowNodes.set(def.key, { left, right, diff, rel });
    }
  }

  private bindEvents(): void {
    // 工具栏一键固有方案下拉：保持即选即生效；点选“自主微调”时打开设置弹窗
    const toolbarPreset = mustEl<HTMLSelectElement>('view3-compare-preset');
    const modalPreset = mustEl<HTMLSelectElement>('view3-modal-preset');
    const v3Modal = mustEl('v3-settings-modal');
    toolbarPreset.addEventListener('change', () => {
      const raw = toolbarPreset.value;
      if (raw === 'custom') {
        this.modalDraftDirty = false;
        v3Modal.hidden = false;
        toolbarPreset.value = modalPreset.value;
        return;
      }
      this.applyStandardPreset(raw as StandardComparePresetId);
    });

    // 弹窗内固有方案下拉：纳入草稿预演（填入控件并提示，点“加载并复位”或“完成”后生效）
    modalPreset.addEventListener('change', () => {
      const raw = modalPreset.value;
      if (raw === 'custom') {
        this.previewModalDraft();
        return;
      }
      const preset = getStandardComparePreset(raw as StandardComparePresetId);
      this.sidesSwapped = false;
      mustEl<HTMLInputElement>('view3-duration').value = String(preset.recommendedTicks);
      const durPresetEl = mustEl<HTMLSelectElement>('view3-duration-preset');
      durPresetEl.value = Array.from(durPresetEl.options).some((o) => o.value === String(preset.recommendedTicks))
        ? String(preset.recommendedTicks)
        : 'custom';
      this.syncDropdownsForScenario(preset.scenarioId, preset.baselinePolicy, preset.oursPolicy, preset.id, {
        state: 'info',
        text: `预览：已填入「${preset.shortLabel}」（${preset.baselinePolicy} vs ${preset.oursPolicy} · ${preset.recommendedTicks}t），点击“加载并复位”或“完成”后生效。`,
      }, true);
      this.modalDraftDirty = true;
    });

    // 弹窗内左策略、右策略、对比场景、种子、时长变更：仅更新草稿预演提示，不触发后台双内核重跑
    for (const id of ['view3-left-policy', 'view3-right-policy', 'view3-scenario']) {
      mustEl<HTMLSelectElement>(id).addEventListener('change', () => this.previewModalDraft());
    }
    mustEl<HTMLInputElement>('view3-seed').addEventListener('change', () => {
      this.previewModalDraft();
    });
    const durationInput = mustEl<HTMLInputElement>('view3-duration');
    const durationPreset = mustEl<HTMLSelectElement>('view3-duration-preset');
    durationInput.addEventListener('change', () => {
      const val = Number.parseInt(durationInput.value, 10);
      const hasPreset = Array.from(durationPreset.options).some((o) => o.value === String(val));
      durationPreset.value = hasPreset ? String(val) : 'custom';
      this.previewModalDraft();
    });
    durationPreset.addEventListener('change', () => {
      if (durationPreset.value === 'custom') {
        durationInput.focus();
        durationInput.select();
        return;
      }
      durationInput.value = durationPreset.value;
      this.previewModalDraft();
    });
    // 推进倍速切换按钮（1x -> 3x -> 10x 循环），方便快速观察 40,000~100,000 tick 长周期演化
    mustEl<HTMLButtonElement>('btn-v3-speed').addEventListener('click', (ev) => {
      const order: readonly (1 | 3 | 10)[] = [1, 3, 10];
      const next = order[(order.indexOf(this.speedMultiplier) + 1) % order.length] ?? 1;
      this.speedMultiplier = next;
      setText(ev.currentTarget as HTMLButtonElement, `⚡ ${next}x`);
    });
    // 点击“互换”：在保持当前场景可比池的前提下对调左右显示位置与标签，再交叉赋回选中值并重跑
    mustEl<HTMLButtonElement>('btn-swap').addEventListener('click', () => {
      const l = mustEl<HTMLSelectElement>('view3-left-policy');
      const r = mustEl<HTMLSelectElement>('view3-right-policy');
      const prevLeft = l.value as PolicyGroupId;
      const prevRight = r.value as PolicyGroupId;
      this.sidesSwapped = !this.sidesSwapped;
      const baseline = this.sidesSwapped ? prevLeft : prevRight;
      const ours = this.sidesSwapped ? prevRight : prevLeft;
      const presetVal = (mustEl<HTMLSelectElement>('view3-compare-preset').value || this.activePresetId) as ComparePresetSelectValue;
      this.syncDropdownsForScenario(this.scenarioId as CompareScenarioId, baseline, ours, presetVal);
      this.reloadCompare();
      showGlobalToast(`已互换左右显示位置：左 ${l.value} / 右 ${r.value}`, 'info');
    });
    // 点击“加载并复位”：按当前工具栏配置重置双实例并清空历史采样曲线
    mustEl<HTMLButtonElement>('btn-v3-reset').addEventListener('click', () => {
      this.reloadCompare();
      showGlobalToast('双实例已按相同 ScenarioPlan 复位加载', 'success');
    });
    // 点击运行/暂停按钮：若已跑到终点且处于暂停态则重新加载从头运行；否则仅翻转运行/暂停开关
    mustEl<HTMLButtonElement>('btn-v3-run').addEventListener('click', () => {
      if (this.leftKernel.tick >= this.durationTicks && !this.v3Running) {
        this.reloadCompare();
        return;
      }
      this.v3Running = !this.v3Running;
      this.updateRunButton();
    });
    // 点击“单步 100 tick”：左右同步推进 100 tick 并强制记录采样，随后立即刷新全部面板与四张曲线图
    mustEl<HTMLButtonElement>('btn-v3-step').addEventListener('click', () => {
      this.stepBoth(100, true);
      this.refreshAllPanels(true);
    });
    mustEl<HTMLSelectElement>('v3-matrix-color-mode').addEventListener('change', (event) => {
      const v = (event.target as HTMLSelectElement).value;
      this.v3MatrixColorMode = v === 'zone' ? 'zone' : 'usage';
      this.refreshAllPanels(false);
    });
    // 点击“导出实验 CSV”：异步执行导出并显示结果反馈；若 Promise 拒绝则更新状态栏并弹警告 Toast
    mustEl<HTMLButtonElement>('btn-export-csv').addEventListener('click', () => {
      void this.exportCompareCsv().then((res) => this.showExportFeedback(res)).catch((err) => {
        const msg = `导出失败：${err instanceof Error ? err.message : String(err)}`;
        setText(mustEl('v3-export-status'), msg);
        showGlobalToast(msg, 'warning');
      });
    });

    // 对比设置弹窗开关：
    // - 打开时记录“未修改”初态；
    // - 点“完成”若草稿有改动则提交重载后关闭；
    // - 点“×”/遮罩/Esc 视为取消，恢复已生效参数快照后关闭。
    const cancelModal = (): void => {
      this.restoreCommittedSettingsToModal();
      v3Modal.hidden = true;
    };
    mustEl('btn-open-v3-settings').addEventListener('click', () => {
      this.modalDraftDirty = false;
      v3Modal.hidden = false;
    });
    mustEl('btn-close-v3-settings').addEventListener('click', cancelModal);
    mustEl('btn-done-v3-settings').addEventListener('click', () => {
      if (this.modalDraftDirty) {
        this.reloadCompare();
      }
      v3Modal.hidden = true;
    });
    v3Modal.addEventListener('click', (event) => {
      if (event.target === v3Modal) cancelModal();
    });
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !v3Modal.hidden) cancelModal();
    });

    // 曲线图 vs 对比明细表 标签页切换
    const tabCharts = mustEl('tab-v3-charts');
    const tabTable = mustEl('tab-v3-table');
    const paneCharts = mustEl('v3-pane-charts');
    const paneTable = mustEl('v3-pane-table');
    const activateSubtab = (which: 'charts' | 'table'): void => {
      tabCharts.classList.toggle('active', which === 'charts');
      tabTable.classList.toggle('active', which === 'table');
      paneCharts.hidden = which !== 'charts';
      paneTable.hidden = which !== 'table';
    };
    tabCharts.addEventListener('click', () => {
      activateSubtab('charts');
      for (const inst of this.charts) inst.resize();
      this.drawCharts();
    });
    tabTable.addEventListener('click', () => {
      activateSubtab('table');
    });

    // 底部结论栏“展开/收起六维详情”切换按钮：默认收起保持主图表区宽敞
    mustEl<HTMLButtonElement>('btn-v3-toggle-dims').addEventListener('click', (ev) => {
      this.conclusionDimsExpanded = !this.conclusionDimsExpanded;
      const card = mustEl('v3-conclusion-card');
      card.dataset.expanded = this.conclusionDimsExpanded ? 'true' : 'false';
      mustEl('v3-conclusion-dims').hidden = !this.conclusionDimsExpanded;
      setText(ev.currentTarget as HTMLButtonElement, this.conclusionDimsExpanded ? '▴ 收起详情' : '▾ 展开六维详情');
      for (const inst of this.charts) inst.resize();
    });
  }

  // 同步运行按钮文案（运行中 / 暂停中 / 已到终点可重新运行）、active 高亮类与 data-running 属性
  private updateRunButton(): void {
    const btn = mustEl<HTMLButtonElement>('btn-v3-run');
    setText(btn, this.v3Running ? '⏸ 暂停对比' : (this.leftKernel.tick >= this.durationTicks ? '↻ 重新运行对比' : '▶ 开始对比'));
    btn.classList.toggle('active', this.v3Running);
    btn.dataset.running = this.v3Running ? 'true' : 'false';
  }

  // 重新加载左右对比：先通过 resolveCompareSelection 仲裁所选组合是否具备可比性，
  // 有可比性则按所选执行并裁剪下拉池，无可比性则回退固有标准方案并提示原因，确保一键预设与自主微调零冲突。
  reloadCompare(initial = false): void {
    const rawLeft = (mustEl<HTMLSelectElement>('view3-left-policy').value || (this.sidesSwapped ? 'G4_OURS' : 'G1_FF')) as PolicyGroupId;
    const rawRight = (mustEl<HTMLSelectElement>('view3-right-policy').value || (this.sidesSwapped ? 'G1_FF' : 'G4_OURS')) as PolicyGroupId;
    const baselineCandidate = this.sidesSwapped ? rawRight : rawLeft;
    const oursCandidate = this.sidesSwapped ? rawLeft : rawRight;
    const rawScenario = mustEl<HTMLSelectElement>('view3-scenario').value || 'S2';
    const durRaw = Number.parseInt(mustEl<HTMLInputElement>('view3-duration').value, 10);

    const resolved = resolveCompareSelection({
      scenarioId: rawScenario,
      baselinePolicy: baselineCandidate,
      oursPolicy: oursCandidate,
      durationTicks: Number.isFinite(durRaw) ? durRaw : DURATION_TICKS,
      fallbackPresetId: this.activePresetId,
    });

    if (resolved.usedFallback) {
      // 不可比回退到标准固有方案时同步恢复“左对照 / 右自研”的标准方向；拦截详情只展示在设置弹窗 #v3-rule-note 中，不再右下角刷屏弹窗
      this.sidesSwapped = false;
    }

    const preset = getStandardComparePreset(resolved.presetValue as StandardComparePresetId);
    const noteOverride = resolved.usedFallback && !initial
      ? {
          state: 'warning' as const,
          text: `已拦截不可比组合：${resolved.fallbackReason ?? ''}，已自动按「${preset.shortLabel}」（${resolved.baselinePolicy} vs ${resolved.oursPolicy}）运行。`,
        }
      : undefined;
    // 复用同一辅助方法同步当前场景对应的下拉选项池（保留并标注无对比意义项）及规则说明状态
    this.syncDropdownsForScenario(
      resolved.scenarioId,
      resolved.baselinePolicy,
      resolved.oursPolicy,
      resolved.presetValue,
      noteOverride,
    );

    const scenarioId = resolved.scenarioId;
    const leftPolicy = this.sidesSwapped ? resolved.oursPolicy : resolved.baselinePolicy;
    const rightPolicy = this.sidesSwapped ? resolved.baselinePolicy : resolved.oursPolicy;
    const targetDuration = resolved.durationTicks;

    // 解析种子为非负整数：非法输入（NaN 或负数）回退默认 42，并把校验后的值回写到种子输入框
    const seedVal = Number.parseInt(mustEl<HTMLInputElement>('view3-seed').value, 10);
    const seed = Number.isFinite(seedVal) && seedVal >= 0 ? seedVal : 42;
    mustEl<HTMLInputElement>('view3-seed').value = String(seed);
    mustEl<HTMLInputElement>('view3-duration').value = String(targetDuration);
    const durPresetEl = mustEl<HTMLSelectElement>('view3-duration-preset');
    durPresetEl.value = Array.from(durPresetEl.options).some((o) => o.value === String(targetDuration))
      ? String(targetDuration)
      : 'custom';
    // 把校验后的场景与种子保存到实例字段，后续导出 CSV 配置摘要与文件名时直接使用
    this.scenarioId = scenarioId;
    this.seed = seed;
    // 同步更新已生效参数快照，供弹窗取消回滚使用
    this.committedSettings = {
      scenarioId,
      baselinePolicy: resolved.baselinePolicy,
      oursPolicy: resolved.oursPolicy,
      seed,
      durationTicks: targetDuration,
      sidesSwapped: this.sidesSwapped,
      presetValue: resolved.presetValue,
      activePresetId: this.activePresetId,
    };
    this.modalDraftDirty = false;
    // 固定 8 核、RR 调度、开启后台守护，保证左右唯一变量是策略组；对比总时长按用户设置传入 buildScenarioPlan
    const cpuCount = 8;
    const plan = buildScenarioPlan(scenarioId, seed, { durationTicks: targetDuration });
    this.durationTicks = plan.durationTicks || DURATION_TICKS;
    setText(mustEl('v3-duration-total'), String(this.durationTicks));
    setText(mustEl('v3-cfg-summary'), `${leftPolicy} vs ${rightPolicy} · ${scenarioId} · seed=${seed} · ${this.durationTicks}t`);
    // 在图表顶栏精准说明当前场景的核心比较焦点
    setText(mustEl('v3-charts-hint'), `${SCENARIO_COMPARE_RULES[scenarioId].focusSummary} · 点击图例可显隐`);
    // 左右两个 Kernel 实例仅在 policyGroup 上不同，种子、核数、调度器与后台守护开关完全一致
    this.leftKernel = new Kernel({
      rootSeed: seed,
      cpuCount,
      schedulerAlgorithm: 'RR',
      policyGroup: leftPolicy,
      backgroundDaemons: true,
    });
    this.rightKernel = new Kernel({
      rootSeed: seed,
      cpuCount,
      schedulerAlgorithm: 'RR',
      policyGroup: rightPolicy,
      backgroundDaemons: true,
    });
    // 将同一份 ScenarioPlan 外部到达计划分别装载进左右内核，严格保证两边接收的负载输入一致
    this.leftKernel.loadScenarioPlan(plan);
    this.rightKernel.loadScenarioPlan(plan);

    // 复位运行标志（首次打开程序保持暂停，等待用户点击“▶ 开始对比”）、步进欠账与历史样本数组
    this.v3Running = !initial;
    this.tickDebt = 0;
    this.samples = [];
    this.lastSampleTick = 0;
    this.recordSample(true);
    this.chartsNeedFullReset = true; // 换场景/换策略复位时恢复全部曲线默认显示
    this.updateRunButton();
    this.buildChartLegends();
    this.refreshAllPanels(true);
    void initial;
  }

  // 左右双内核同步步进 n tick（取非负整数），步进后严格校验两边 tick 相等，失同步立即抛错暴露问题
  private stepBoth(n: number, forceSample = false): void {
    const safeN = Math.max(0, Math.floor(n));
    // 仅在步数大于 0 时才分别调用左右内核的 step，保证两边每次推进的整数 tick 数完全相同
    if (safeN > 0) {
      this.leftKernel.step(safeN);
      this.rightKernel.step(safeN);
    }
    // 同步性硬校验：一旦出现左右 tick 不一致立即抛出异常，防止后续曲线与表格误读
    if (this.leftKernel.tick !== this.rightKernel.tick) {
      throw new Error(`双实例 tick 失同步：left=${this.leftKernel.tick}, right=${this.rightKernel.tick}`);
    }
    // 步进结束后按采样间隔规则（或强制标志）记录一个时间序列采样点
    this.recordSample(forceSample);
  }

  // 记录一条时间序列采样：随总时长动态放大采样步长保证全周期 <= MAX_SAMPLES(1000) 且不丢弃早期曲线；严格从 MetricsSnapshot 读数
  private recordSample(force: boolean): void {
    const tick = this.leftKernel.tick;
    const sampleStep = Math.max(SAMPLE_STEP, Math.ceil(this.durationTicks / MAX_SAMPLES));
    if (!force && tick - this.lastSampleTick < sampleStep) return;
    const lm = this.leftKernel.getMetricsSnapshot();
    const rm = this.rightKernel.getMetricsSnapshot();
    // 把当前 tick 与左右两侧的 FreePool、半满率、准入率、OOM、完成批次、Slab 归还打包压入样本数组
    this.samples.push({
      tick,
      leftFree: lm.freePoolFrames,
      rightFree: rm.freePoolFrames,
      leftRetained: lm.retainedPagePermille,
      rightRetained: rm.retainedPagePermille,
      leftAdmission: lm.admissionRatePermille,
      rightAdmission: rm.admissionRatePermille,
      leftOom: lm.oomRejectCount,
      rightOom: rm.oomRejectCount,
      leftCompleted: lm.completedTaskCount,
      rightCompleted: rm.completedTaskCount,
      leftSlab: lm.slabPagesRecycled,
      rightSlab: rm.slabPagesRecycled,
      leftStranded: Math.round(lm.meanStrandedBytes),
      rightStranded: Math.round(rm.meanStrandedBytes),
      leftMoved: lm.movedSlots,
      rightMoved: rm.movedSlots,
    });
    this.lastSampleTick = tick;
    // 样本总数超过 MAX_SAMPLES(1000) 时从头部剔除最旧样本，限制长时间运行的内存占用
    if (this.samples.length > MAX_SAMPLES) {
      this.samples.splice(0, this.samples.length - MAX_SAMPLES);
    }
  }

  // 重建图表下方的“实时数值读数条”（纯文字读数，不做成线条图例以免与 ECharts 可点击图例混淆）与对比表左右表头
  private buildChartLegends(): void {
    this.legendNodes.clear();
    const lp = getPolicyPreset(this.leftKernel.getConfig().policyGroup);
    const rp = getPolicyPreset(this.rightKernel.getConfig().policyGroup);
    const leftName = `左 ${lp.groupId}`;
    const rightName = `右 ${rp.groupId}`;

    // 在指定读数容器追加一个“同色小圆点 + 数值文本”结构并缓存数值节点，颜色与 ECharts 曲线一一对应
    const addItem = (hostId: string, key: string, color: string, base: string): void => {
      const host = mustEl(hostId);
      const chip = el('span', 'legend-chip');
      const dot = el('span', '', '● ');
      dot.style.color = color;
      const value = el('span', '', base);
      chip.append(dot, value);
      host.appendChild(chip);
      this.legendNodes.set(key, { value, base });
    };

    for (const id of ['v3-legend-1', 'v3-legend-2', 'v3-legend-3', 'v3-legend-4']) {
      const host = mustEl(id);
      host.replaceChildren();
      host.appendChild(el('span', 'muted', '当前值读数：'));
    }
    // 各图读数颜色与对应 ECharts 序列颜色严格一致（同图内各不相同）
    addItem('v3-legend-1', 'c1-l', CHART_COLORS.orange, `${leftName} Slab 归还`);
    addItem('v3-legend-1', 'c1-r', CHART_COLORS.blue, `${rightName} Slab 归还`);

    addItem('v3-legend-2', 'c2-lr', CHART_COLORS.orange, `${leftName} 半满率`);
    addItem('v3-legend-2', 'c2-rr', CHART_COLORS.blue, `${rightName} 半满率`);

    addItem('v3-legend-3', 'c3-ls', CHART_COLORS.orange, `${leftName} 滞留字节`);
    addItem('v3-legend-3', 'c3-rs', CHART_COLORS.blue, `${rightName} 滞留字节`);

    addItem('v3-legend-4', 'c4-lm', CHART_COLORS.orange, `${leftName} 合并搬移`);
    addItem('v3-legend-4', 'c4-rm', CHART_COLORS.blue, `${rightName} 合并搬移`);
    addItem('v3-legend-4', 'c4-lo', CHART_COLORS.purple, '左 OOM');
    addItem('v3-legend-4', 'c4-ro', CHART_COLORS.green, '右 OOM');

    // 同步刷新对比表表头文本为“左侧/右侧 + 策略短标签 + 策略组编号”
    const leftPreset = getPolicyPreset(this.leftKernel.getConfig().policyGroup);
    const rightPreset = getPolicyPreset(this.rightKernel.getConfig().policyGroup);
    setText(mustEl('v3-th-left'), `左侧 ${leftPreset.shortLabel} (${leftPreset.groupId})`);
    setText(mustEl('v3-th-right'), `右侧 ${rightPreset.shortLabel} (${rightPreset.groupId})`);
  }

  // 刷新四张图图例条目末尾的实时数值（统一经由公开指标快照读取，避免绕过门面直触 memory）
  private refreshLegendsCurrentValues(): void {
    const mL = this.leftKernel.getMetricsSnapshot();
    const mR = this.rightKernel.getMetricsSnapshot();
    // 内部小工具：按图例 key 找到缓存节点，把 base 前缀与新后缀拼在一起写入文本
    const setL = (key: string, suffix: string): void => {
      const item = this.legendNodes.get(key);
      if (item) setText(item.value, `${item.base}: ${suffix}`);
    };
    // 依次刷新 10 个图例项实时数值：图 1 Slab 归还、图 2 半满率、图 3 平均滞留字节、图 4 合并搬移 & OOM
    setL('c1-l', `${mL.slabPagesRecycled}`);
    setL('c1-r', `${mR.slabPagesRecycled}`);
    setL('c2-lr', `${(mL.retainedPagePermille / 10).toFixed(1)}%`);
    setL('c2-rr', `${(mR.retainedPagePermille / 10).toFixed(1)}%`);
    setL('c3-ls', `${Math.round(mL.meanStrandedBytes)} B`);
    setL('c3-rs', `${Math.round(mR.meanStrandedBytes)} B`);
    setL('c4-lm', `${mL.movedSlots}`);
    setL('c4-rm', `${mR.movedSlots}`);
    setL('c4-lo', `${mL.oomRejectCount}`);
    setL('c4-ro', `${mR.oomRejectCount}`);
  }

  // 更新小矩阵下方的紧凑颜色图例说明（随染色口径切换）。
  private updateV3MatrixLegend(): void {
    const host = mustEl('v3-matrix-legend-text');
    host.replaceChildren();
    const addSwatch = (hex: string, label: string): void => {
      const wrap = el('span', 'legend-chip');
      const sw = el('i', 'swatch');
      sw.style.backgroundColor = hex;
      wrap.append(sw, document.createTextNode(label));
      host.appendChild(wrap);
    };
    if (this.v3MatrixColorMode === 'usage') {
      addSwatch('#E69F00', '快区业务');
      addSwatch('#2FA36B', '普通区业务');
      addSwatch('#3B82F6', '慢区业务');
      addSwatch(INFRA_PAGE_COLORS.cache, '页缓存');
      addSwatch(INFRA_PAGE_COLORS.kernelBuf, '套接字/内核缓冲');
      addSwatch(INFRA_PAGE_COLORS.stack, '栈页');
      host.appendChild(document.createTextNode('（灰蓝为固定回退基础设施页，彩块为业务寿命页）'));
    } else {
      host.appendChild(document.createTextNode('按各页所属寿命区账本归属染色（普通区内基础设施与业务页同为该区色）；斜线=内核栈，深灰=FreePool。'));
    }
  }

  // 刷新左右小矩阵卡片信息、两张物理页小矩阵、进度条提示、对比表与图例数值，可选一并重绘四张曲线图
  private refreshAllPanels(drawChartsToo: boolean): void {
    // 读取左右内核完整快照与对应策略预设对象，并取内存快照中的 FreePool 剩余片数用于副文本显示
    const leftSnap = this.leftKernel.snapshot();
    const rightSnap = this.rightKernel.snapshot();
    const lp = getPolicyPreset(leftSnap.config.policyGroup);
    const rp = getPolicyPreset(rightSnap.config.policyGroup);
    const freeL = leftSnap.memory.freePoolFrames;
    const freeR = rightSnap.memory.freePoolFrames;
    const privFreeL = leftSnap.zoneSummaries.reduce((acc, z) => acc + (z.privateFreeCount ?? 0), 0);
    const privFreeR = rightSnap.zoneSummaries.reduce((acc, z) => acc + (z.privateFreeCount ?? 0), 0);

    // 更新左右卡片主标题与副文本：G3 固定配额模式补充各区私有空闲总片数，避免误把 FreePool=0 读作全程耗尽
    setText(mustEl('v3-left-title'), `左侧：${lp.shortLabel} · ${lp.label}`);
    setText(mustEl('v3-right-title'), `右侧：${rp.shortLabel} · ${rp.label}`);
    const pairMode = this.committedSettings?.presetValue === 'custom' ? '（自主微调组合）' : '';
    setText(
      mustEl('v3-active-pair-label'),
      `当前生效：左 ${lp.shortLabel} vs 右 ${rp.shortLabel}${pairMode}`,
    );
    setText(
      mustEl('v3-left-sub'),
      leftSnap.memory.layoutMode === 'G3_QUOTA'
        ? `策略组 ${leftSnap.config.policyGroup} · 模式 ${leftSnap.memory.layoutMode}\ntick = ${leftSnap.tick} · 各区私有空闲合计 = ${privFreeL} 片（公共池 FreePool=0 属配额模式预期）`
        : `策略组 ${leftSnap.config.policyGroup} · 模式 ${leftSnap.memory.layoutMode}\ntick = ${leftSnap.tick} · FreePool = ${freeL} / ${leftSnap.memory.zoneIndex.length} 片 · 占用 = ${leftSnap.memory.zoneIndex.length - freeL} 片`,
    );
    mustEl('v3-left-sub').style.whiteSpace = 'pre-line';
    setText(
      mustEl('v3-right-sub'),
      rightSnap.memory.layoutMode === 'G3_QUOTA'
        ? `策略组 ${rightSnap.config.policyGroup} · 模式 ${rightSnap.memory.layoutMode}\ntick = ${rightSnap.tick} · 各区私有空闲合计 = ${privFreeR} 片（公共池 FreePool=0 属配额模式预期）`
        : `策略组 ${rightSnap.config.policyGroup} · 模式 ${rightSnap.memory.layoutMode}\ntick = ${rightSnap.tick} · FreePool = ${freeR} / ${rightSnap.memory.zoneIndex.length} 片 · 占用 = ${rightSnap.memory.zoneIndex.length - freeR} 片`,
    );
    mustEl('v3-right-sub').style.whiteSpace = 'pre-line';
    // 把当前左右策略组编号写到卡片 dataset 中，方便自动化测试确认两侧加载的策略无误
    mustEl('v3-left-card').dataset.policy = leftSnap.config.policyGroup;
    mustEl('v3-right-card').dataset.policy = rightSnap.config.policyGroup;

    // 固定 scale=1、pan=0、ts=0 绘制左右两张小矩阵：关闭缩放平移与动效偏移，
    // 且显式传递容器尺寸提示（View3 隐藏初始化时若不传会回退 480px，导致 140×140 盒子只裁出中间空闲区而看不到前几行占用页）。
    const calcMiniSize = (canvas: HTMLCanvasElement): number => {
      const w = canvas.parentElement?.clientWidth ?? 0;
      return w > 24 ? Math.min(152, Math.max(80, w - 4)) : 136;
    };
    const leftCanvas = mustEl<HTMLCanvasElement>('v3-left-matrix');
    const rightCanvas = mustEl<HTMLCanvasElement>('v3-right-matrix');
    let leftCat: Uint8Array | undefined;
    let rightCat: Uint8Array | undefined;
    if (this.v3MatrixColorMode === 'usage') {
      const tickKey = `${leftSnap.tick}:${rightSnap.tick}:${leftSnap.config.policyGroup}:${rightSnap.config.policyGroup}`;
      if (!this.v3CatCache || this.v3CatCache.key !== tickKey) {
        this.v3CatCache = {
          key: tickKey,
          left: computePageCategory(leftSnap.memory.zoneIndex.length, this.leftKernel.memory),
          right: computePageCategory(rightSnap.memory.zoneIndex.length, this.rightKernel.memory),
        };
      }
      leftCat = this.v3CatCache.left;
      rightCat = this.v3CatCache.right;
    }
    this.updateV3MatrixLegend();
    drawMatrix(leftCanvas, {
      snap: leftSnap.memory,
      zones: leftSnap.zoneConfigs,
      totalFrames: leftSnap.memory.zoneIndex.length,
      scale: 1,
      panX: 0,
      panY: 0,
      ts: 0,
      showFlags: true,
      cssSizeHint: calcMiniSize(leftCanvas),
      colorMode: this.v3MatrixColorMode,
      pageCategory: leftCat,
    });
    drawMatrix(rightCanvas, {
      snap: rightSnap.memory,
      zones: rightSnap.zoneConfigs,
      totalFrames: rightSnap.memory.zoneIndex.length,
      scale: 1,
      panX: 0,
      panY: 0,
      ts: 0,
      showFlags: true,
      cssSizeHint: calcMiniSize(rightCanvas),
      colorMode: this.v3MatrixColorMode,
      pageCategory: rightCat,
    });

    // 更新 tick 数字、进度组件的悬浮提示 title 以及 dataset.tick / dataset.synced 同步状态标记
    setText(mustEl('v3-tick'), String(this.leftKernel.tick));
    const progressText = this.leftKernel.tick >= this.durationTicks && !this.v3Running
      ? `tick ${this.leftKernel.tick} / ${this.durationTicks}（已到达目标时长，自动暂停；可单步或点重新运行）`
      : `tick ${this.leftKernel.tick} / ${this.durationTicks} · 左右同步=${this.leftKernel.tick === this.rightKernel.tick ? '是' : '否'}`;
    mustEl('v3-progress').title = progressText;
    mustEl('v3-progress').dataset.tick = String(this.leftKernel.tick);
    mustEl('v3-progress').dataset.synced = this.leftKernel.tick === this.rightKernel.tick ? 'true' : 'false';

    // 刷新对比表数值、对比结论卡片与图例当前值；仅在显式要求 drawChartsToo 时重绘四张曲线图以节省绘制开销
    this.updateTableCells();
    const conclusion = buildCompareConclusion({
      scenarioId: this.scenarioId,
      tick: this.leftKernel.tick,
      durationTicks: this.durationTicks,
      leftName: lp.shortLabel,
      rightName: rp.shortLabel,
      leftIsG3: lp.poolMode === 'G3_QUOTA',
      rightIsG3: rp.poolMode === 'G3_QUOTA',
      leftMetrics: this.leftKernel.getMetricsSnapshot(),
      rightMetrics: this.rightKernel.getMetricsSnapshot(),
    });
    const conclusionCard = mustEl('v3-conclusion-card');
    conclusionCard.dataset.verdict = conclusion.verdict;
    setText(mustEl('v3-conclusion-badge'), conclusion.badgeText);
    setText(mustEl('v3-conclusion-score'), conclusion.scoreSummary);
    const conclusionTextEl = mustEl('v3-conclusion-text');
    setText(conclusionTextEl, conclusion.summaryText);
    conclusionTextEl.title = conclusion.summaryText;
    const toggleBtn = mustEl<HTMLButtonElement>('btn-v3-toggle-dims');
    const dimsHost = mustEl('v3-conclusion-dims');
    if (conclusion.dimensions.length === 0) {
      toggleBtn.hidden = true;
      dimsHost.hidden = true;
      dimsHost.replaceChildren();
    } else {
      toggleBtn.hidden = false;
      dimsHost.hidden = !this.conclusionDimsExpanded;
      dimsHost.replaceChildren(...conclusion.dimensions.map((line) => el('div', 'v3-conclusion-dim-item', line)));
    }
    this.refreshLegendsCurrentValues();
    if (drawChartsToo) this.drawCharts();
  }

  // 刷新对比表所有单元格：对 G3 固定配额模式的公共池耗尽列做明确消歧提示，同时保持 raw 数值写入 dataset
  private updateTableCells(): void {
    const mL = this.leftKernel.getMetricsSnapshot();
    const mR = this.rightKernel.getMetricsSnapshot();
    const fL = mL.freePoolFrames;
    const fR = mR.freePoolFrames;
    const leftIsG3 = getPolicyPreset(this.leftKernel.getConfig().policyGroup).poolMode === 'G3_QUOTA';
    const rightIsG3 = getPolicyPreset(this.rightKernel.getConfig().policyGroup).poolMode === 'G3_QUOTA';
    for (const def of METRIC_ROWS) {
      const nodes = this.tableRowNodes.get(def.key);
      if (!nodes) continue;
      // 调用该指标定义的取值函数分别得到左右原始数值，并计算右减左的差值 d
      const lv = def.value(mL, fL);
      const rv = def.value(mR, fR);
      const d = rv - lv;
      if (def.key === 'poolEmptyTimePermille' && (leftIsG3 || rightIsG3)) {
        setText(nodes.left, leftIsG3 ? '—（G3 无私有公共池）' : def.format(lv));
        setText(nodes.right, rightIsG3 ? '—（G3 无私有公共池）' : def.format(rv));
        setText(nodes.diff, '—');
        setText(nodes.rel, '—');
      } else {
        setText(nodes.left, leftIsG3 && def.key === 'freePoolFrames' ? `${def.format(lv)}（空闲在各区私有池）` : def.format(lv));
        setText(nodes.right, rightIsG3 && def.key === 'freePoolFrames' ? `${def.format(rv)}（空闲在各区私有池）` : def.format(rv));
        // 差值列优先使用该指标自定义的 formatDiff（如千分比转百分点），未定义时退回带符号整数格式
        setText(nodes.diff, def.formatDiff ? def.formatDiff(d) : signedInt(d));
        // 相对变化以左值为基准取绝对值分母；正变化带 + 号并保留 1 位小数，随后把左右原始数值写入行 dataset
        const rel = lv === 0 ? null : (d / Math.abs(lv)) * 100;
        setText(nodes.rel, rel === null ? '—' : `${rel > 0 ? '+' : ''}${rel.toFixed(1)}%`);
      }
      const row = mustEl(`v3-row-${def.key}`);
      row.dataset.leftRaw = String(lv);
      row.dataset.rightRaw = String(rv);
    }
  }

  // 惰性初始化四个 ECharts 实例并用 requestAnimationFrame 包裹 resize，彻底消掉 ResizeObserver 环回控制台报错
  private ensureECharts(): void {
    if (this.charts.length === 4) return;
    for (let i = 1; i <= 4; i += 1) {
      this.charts.push(echarts.init(mustEl(`v3-chart-${i}`), undefined, { renderer: 'canvas' }));
    }
    if (typeof ResizeObserver !== 'undefined' && !this.chartsResizeObserver) {
      this.chartsResizeObserver = new ResizeObserver(() => {
        window.cancelAnimationFrame(this.resizeRafId);
        this.resizeRafId = window.requestAnimationFrame(() => {
          for (const inst of this.charts) {
            const dom = inst.getDom();
            if (dom.clientWidth > 0 && dom.clientHeight > 0) inst.resize();
          }
        });
      });
      for (const inst of this.charts) this.chartsResizeObserver.observe(inst.getDom());
    }
  }

  // 构建单张 ECharts 折线图配置：原生 legend 支持点击显隐线条，动画关闭保证实时刷新平稳，序列颜色严格唯一
  private buildEChartOption(
    s: readonly CompareSample[],
    xMax: number,
    specs: ReadonlyArray<{ name: string; color: string; rightAxis?: boolean; dashed?: boolean; width?: number; pick: (p: CompareSample) => number }>,
    opt: {
      leftMin?: number; leftMax?: number; rightMin?: number; rightMax?: number;
      leftMinInterval?: number; rightMinInterval?: number;
      leftAxisFmt?: (v: number) => string; rightAxisFmt?: (v: number) => string;
      fmt: (v: number) => string;
    },
  ): EChartsCoreOption {
    const colors = specs.map((sp) => sp.color);
    // 硬校验：同一图内不得出现两个相同颜色的序列（小写归一后比较十六进制色值）
    if (new Set(colors.map((c) => c.toLowerCase())).size !== colors.length) {
      throw new Error(`同一图表内曲线颜色重复：${colors.join(',')}`);
    }
    const hasRight = specs.some((sp) => sp.rightAxis);

    const leftAxisLabel: Record<string, unknown> = { color: '#475569', fontSize: 10 };
    if (opt.leftAxisFmt) leftAxisLabel.formatter = opt.leftAxisFmt;
    const leftAxis: Record<string, unknown> = {
      type: 'value',
      min: opt.leftMin ?? 0,
      axisLabel: leftAxisLabel,
      axisLine: { show: true, lineStyle: { color: '#94A3B8' } },
      splitLine: { lineStyle: { color: '#E2E8F0' } },
    };
    if (opt.leftMax !== undefined) leftAxis.max = opt.leftMax;
    if (opt.leftMinInterval !== undefined) leftAxis.minInterval = opt.leftMinInterval;
    const yAxis: Array<Record<string, unknown>> = [leftAxis];
    if (hasRight) {
      const rightAxisLabel: Record<string, unknown> = { color: '#475569', fontSize: 10 };
      if (opt.rightAxisFmt) rightAxisLabel.formatter = opt.rightAxisFmt;
      const rightAxis: Record<string, unknown> = {
        type: 'value',
        position: 'right',
        min: opt.rightMin ?? 0,
        axisLabel: rightAxisLabel,
        axisLine: { show: true, lineStyle: { color: '#94A3B8' } },
        splitLine: { show: false },
      };
      if (opt.rightMax !== undefined) rightAxis.max = opt.rightMax;
      if (opt.rightMinInterval !== undefined) rightAxis.minInterval = opt.rightMinInterval;
      yAxis.push(rightAxis);
    }

    return {
      backgroundColor: '#FFFFFF',
      animation: false,
      color: colors,
      legend: {
        type: 'scroll',
        selectedMode: true, // 开启点击图例切换显示/隐藏对应曲线
        top: 2,
        left: 10,
        right: 10,
        itemWidth: 20,
        itemHeight: 10,
        itemGap: 14,
        inactiveColor: '#94A3B8',
        textStyle: { color: '#0F172A', fontSize: 11 },
        pageIconColor: CHART_COLORS.blue,
        pageIconInactiveColor: '#CBD5E1',
        pageTextStyle: { color: '#475569' },
      },
      tooltip: {
        trigger: 'axis',
        backgroundColor: 'rgba(255,255,255,0.97)',
        borderColor: '#CBD5E1',
        textStyle: { color: '#0F172A', fontSize: 11 },
        axisPointer: { type: 'line', lineStyle: { color: '#94A3B8' } },
        valueFormatter: (v: unknown) => opt.fmt(Number(v)),
      },
      grid: { left: 52, right: hasRight ? 58 : 22, top: 38, bottom: 26 },
      xAxis: {
        type: 'value',
        min: 0,
        max: xMax,
        axisLabel: { color: '#475569', fontSize: 10 },
        axisLine: { lineStyle: { color: '#94A3B8' } },
        splitLine: { show: false },
      },
      yAxis: yAxis as EChartsCoreOption['yAxis'],
      series: specs.map((sp) => ({
        name: sp.name,
        type: 'line' as const,
        yAxisIndex: sp.rightAxis ? 1 : 0,
        showSymbol: false,
        symbolSize: 4,
        smooth: false,
        lineStyle: { width: sp.width ?? 2, color: sp.color, type: sp.dashed ? ('dashed' as const) : ('solid' as const) },
        itemStyle: { color: sp.color },
        emphasis: { focus: 'none' as const, lineStyle: { width: 3 } },
        data: s.map((p) => [p.tick, sp.pick(p)]),
      })),
    };
  }

  // 用 ECharts 绘制四张高区分度对比曲线图（周转效率 / 半满碎片占比 / 时间平均滞留字节 / 主动合并搬移与 OOM 保底）
  private drawCharts(): void {
    this.ensureECharts();
    const s = this.samples;
    const tick = this.leftKernel.tick;
    const xMax = Math.max(this.durationTicks, tick, s.at(-1)?.tick ?? 0);
    const intFmt = (v: number): string => String(Math.round(v));
    const compactNumFmt = (v: number): string => (v >= 1000 ? `${Number((v / 1000).toFixed(1))}k` : String(Math.round(v)));

    // 图 1：Slab 整片归还次数（越快腾空归还越高）
    const opt1 = this.buildEChartOption(
      s,
      xMax,
      [
        { name: '左 Slab 归还', color: CHART_COLORS.orange, width: 3.2, pick: (p) => p.leftSlab },
        { name: '右 Slab 归还', color: CHART_COLORS.blue, width: 2.2, pick: (p) => p.rightSlab },
      ],
      { leftMin: 0, leftMinInterval: 1, leftAxisFmt: compactNumFmt, fmt: intFmt },
    );

    // 图 2：半满滞留页比例（去掉 100% 准入率压扁效应，自适应纵轴直观展现浪潮下普通方案半满激增与本方案稳定压低）
    const opt2 = this.buildEChartOption(
      s,
      xMax,
      [
        { name: '左半满率', color: CHART_COLORS.orange, width: 2.8, pick: (p) => p.leftRetained / 10 },
        { name: '右半满率', color: CHART_COLORS.blue, width: 2.2, pick: (p) => p.rightRetained / 10 },
      ],
      { leftMin: 0, leftMinInterval: 5, leftAxisFmt: (v) => `${Math.round(v)}%`, fmt: (v) => `${v.toFixed(1)}%` },
    );

    // 图 3：时间平均滞留字节 meanStrandedBytes（越低越省内部碎片空间）
    const opt3 = this.buildEChartOption(
      s,
      xMax,
      [
        { name: '左 滞留字节', color: CHART_COLORS.orange, width: 3.0, pick: (p) => p.leftStranded },
        { name: '右 滞留字节', color: CHART_COLORS.blue, width: 2.2, pick: (p) => p.rightStranded },
      ],
      { leftMin: 0, leftMinInterval: 1, leftAxisFmt: compactNumFmt, fmt: (v) => `${Math.round(v)} B` },
    );

    // 图 4：主动合并搬移槽数（左轴，传统混放恒 0，G4 主动搬移腾空）与 OOM 拒绝（右轴，G3 固定配额雪崩 vs G4 零 OOM）
    const opt4 = this.buildEChartOption(
      s,
      xMax,
      [
        { name: '左 合并搬移', color: CHART_COLORS.orange, width: 3.2, pick: (p) => p.leftMoved },
        { name: '右 合并搬移', color: CHART_COLORS.blue, width: 2.2, pick: (p) => p.rightMoved },
        { name: '左 OOM', color: CHART_COLORS.purple, dashed: true, rightAxis: true, width: 3.0, pick: (p) => p.leftOom },
        { name: '右 OOM', color: CHART_COLORS.green, dashed: true, rightAxis: true, width: 1.6, pick: (p) => p.rightOom },
      ],
      {
        leftMin: 0, rightMin: 0, leftMinInterval: 1, rightMinInterval: 1,
        leftAxisFmt: compactNumFmt, rightAxisFmt: compactNumFmt, fmt: intFmt,
      },
    );

    const options = [opt1, opt2, opt3, opt4];
    for (let i = 0; i < this.charts.length; i += 1) {
      const inst = this.charts[i]!;
      if (this.chartsNeedFullReset) inst.setOption(options[i]!, true);
      else inst.setOption(options[i]!, { lazyUpdate: true });
    }
    this.chartsNeedFullReset = false;
  }

  // 构建导出 CSV 的客观指标摘要数据行：严格从 MetricsSnapshot 取数，并对 G3 公共池空耗占比做口径标注
  private buildSummaryCsvRows(): Array<Array<string | number>> {
    const mL = this.leftKernel.getMetricsSnapshot();
    const mR = this.rightKernel.getMetricsSnapshot();
    const fL = mL.freePoolFrames;
    const fR = mR.freePoolFrames;
    const leftIsG3 = getPolicyPreset(this.leftKernel.getConfig().policyGroup).poolMode === 'G3_QUOTA';
    const rightIsG3 = getPolicyPreset(this.rightKernel.getConfig().policyGroup).poolMode === 'G3_QUOTA';
    const rows: Array<Array<string | number>> = [];
    for (const def of METRIC_ROWS) {
      const lv = def.value(mL, fL);
      const rv = def.value(mR, fR);
      if (def.key === 'poolEmptyTimePermille' && (leftIsG3 || rightIsG3)) {
        rows.push([def.label, leftIsG3 ? '—（G3 无私有公共池）' : lv, rightIsG3 ? '—（G3 无私有公共池）' : rv, '—', '—']);
        continue;
      }
      // 相对变化以左值绝对值为分母计算百分比并保留两位小数，左值为 0 时用破折号表示不可比
      const rel = lv === 0 ? '—' : `${(((rv - lv) / Math.abs(lv)) * 100).toFixed(2)}%`;
      rows.push([def.label, lv, rv, rv - lv, rel]);
    }
    return rows;
  }

  // 导出实验 CSV：包含配置摘要区、全部指标当前汇总表与全部历史时间序列，开头加 UTF-8 BOM 防止表格软件乱码
  async exportCompareCsv(): Promise<SaveOutcome> {
    const lc = this.leftKernel.getConfig();
    const rc = this.rightKernel.getConfig();
    const tick = this.leftKernel.tick;
    // 第一段为实验配置摘要行：场景、种子、tick、时长、左右策略组、核数与调度算法、K 配置与同步一致性结论
    const rows: Array<Array<string | number>> = [
      ['SimOS 同负载双实例对比实验导出', ''],
      ['场景 scenarioId', this.scenarioId],
      ['种子 seed', this.seed],
      ['当前 tick', tick],
      ['durationTicks', this.durationTicks],
      ['左策略组', lc.policyGroup],
      ['右策略组', rc.policyGroup],
      ['左 CPU 核数 / 调度', `${lc.cpuCount} / ${lc.schedulerAlgorithm}`],
      ['右 CPU 核数 / 调度', `${rc.cpuCount} / ${rc.schedulerAlgorithm}`],
      ['左 K 配置', lc.kConfig],
      ['右 K 配置', rc.kConfig],
      ['左右 tick 严格一致', this.leftKernel.tick === this.rightKernel.tick ? '是' : '否'],
      [],
      // 第二段为客观指标当前值汇总表头（后接 buildSummaryCsvRows 的 12 行数据）
      ['客观指标摘要', `左侧 ${lc.policyGroup}`, `右侧 ${rc.policyGroup}`, '差值（右-左，原始单位）', '相对变化 %'],
      ...this.buildSummaryCsvRows(),
      [],
      // 第三段为历史采样时间序列标题说明行与 17 列字段表头（1 列 tick + 左右各 8 项指标）
      ['历史采样时间序列（每 25 tick 采样，原始单位：帧片 / 千分比 ‰ / 字节 / 次数）'],
      [
        'tick',
        'left_free_pool_frames', 'right_free_pool_frames',
        'left_retained_permille', 'right_retained_permille',
        'left_admission_permille', 'right_admission_permille',
        'left_oom_reject_count', 'right_oom_reject_count',
        'left_completed_task_count', 'right_completed_task_count',
        'left_slab_pages_recycled', 'right_slab_pages_recycled',
        'left_mean_stranded_bytes', 'right_mean_stranded_bytes',
        'left_moved_slots', 'right_moved_slots',
      ],
    ];
    // 把全部历史时间序列采样点逐行追加到 CSV 数据区
    for (const p of this.samples) {
      rows.push([
        p.tick, p.leftFree, p.rightFree, p.leftRetained, p.rightRetained,
        p.leftAdmission, p.rightAdmission, p.leftOom, p.rightOom,
        p.leftCompleted, p.rightCompleted, p.leftSlab, p.rightSlab,
        p.leftStranded, p.rightStranded, p.leftMoved, p.rightMoved,
      ]);
    }
    // 拼接 UTF-8 BOM 与 CSV 文本，优先走 Electron 原生另存为对话框，非 Electron 环境自动退化为浏览器下载
    const content = '\uFEFF' + buildCsv(rows);
    // 默认文件名包含场景、种子与当前 tick，文件类型过滤器限定为 CSV 表格
    return saveTextContent({
      defaultName: `simos_compare_${this.scenarioId}_${this.seed}_${tick}.csv`,
      content,
      filters: [{ name: 'CSV 表格', extensions: ['csv'] }],
      filterName: 'CSV 表格',
      extensions: ['csv'],
    });
  }

  // 展示导出结果反馈：区分用户取消对话框与成功导出，同步更新导出状态栏文本并弹出对应类型 Toast
  private showExportFeedback(res: SaveOutcome): void {
    const msg = res.canceled
      ? '导出已取消（用户关闭原生另存为对话框）'
      : `已导出实验 CSV：${res.filePath ?? '浏览器下载已触发'}（UTF-8 BOM，共 ${this.samples.length} 个时间序列采样点）`;
    setText(mustEl('v3-export-status'), msg);
    showGlobalToast(msg, res.canceled ? 'warning' : 'success');
  }

  // 帧循环驱动：非激活视图直接跳过；运行时按 120 tick/s 折算步进欠账（单帧最多 60 tick），保证双实例同速推进
  renderFrame(_ts: number, deltaMs: number, active: boolean): void {
    if (!active) return;
    this.frameNo += 1;
    if (this.v3Running) {
      // 帧间隔限制在 0~100ms 防后台切回大步跳变，把毫秒折算为 120 * 倍速 tick/s 的欠账后取整步进
      this.tickDebt += (Math.min(100, Math.max(0, deltaMs)) * 120 * this.speedMultiplier) / 1000;
      // 取欠账的整数部分作为本帧步数并按倍速设置合理单帧上限，兼顾高倍速流畅度与界面响应
      const maxStepsPerFrame = 60 * this.speedMultiplier;
      let steps = Math.floor(this.tickDebt);
      if (steps > maxStepsPerFrame) steps = maxStepsPerFrame;
      // 夹取本帧步数不超过剩余总时长，避免终点出现 100005 / 100000 之类轻微越界显示
      const remaining = Math.max(0, this.durationTicks - this.leftKernel.tick);
      if (steps > remaining) steps = remaining;
      if (steps >= 1) {
        // 扣除本次实际执行的整数步（Math.max 兜底确保欠账非负），小数余量累积到下一帧继续用
        this.tickDebt = Math.max(0, this.tickDebt - steps);
        this.stepBoth(steps, false);
      }
      // 到达目标时长终点：自动暂停、把按钮切为“重新运行对比”、强制补采终点样本并完整刷新一次画面后提前返回
      if (this.leftKernel.tick >= this.durationTicks) {
        this.v3Running = false;
        this.updateRunButton();
        this.recordSample(true);
        this.refreshAllPanels(true);
        this.lastChartTs = _ts;
        this.lastUiTs = _ts;
        return;
      }
    }
    // 运行中的分频节流：指标与小矩阵面板每 180ms 刷新一次（不重画曲线），曲线与图例每 110ms 刷新一次
    const ts = _ts;
    if (ts - this.lastUiTs >= 180) {
      this.lastUiTs = ts;
      this.refreshAllPanels(false);
    }
    if (ts - this.lastChartTs >= 110) {
      this.lastChartTs = ts;
      this.drawCharts();
      this.refreshLegendsCurrentValues();
    }
  }

  // 对外公开的 CSV 导出方法（供应用菜单或调试接口调用），复用导出逻辑并统一显示结果反馈
  exportCsvPublic(): Promise<SaveOutcome> {
    return this.exportCompareCsv().then((res) => {
      this.showExportFeedback(res);
      return res;
    });
  }

  // 返回左侧当前策略组的短标签（供外部调试或测试读取）
  getLeftPolicyLabel(): string {
    return getPolicyPreset(this.leftKernel.getConfig().policyGroup).shortLabel;
  }

  // 返回当前已记录的历史时间序列采样点数量
  getSampleCount(): number {
    return this.samples.length;
  }
}
