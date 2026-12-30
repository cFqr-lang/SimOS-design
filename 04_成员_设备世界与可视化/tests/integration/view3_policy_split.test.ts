/**
 * 视图三左右对比策略隔离、可比性约束与固有方案仲裁回归测试：
 * 1. 验证普通对照侧与自研新算法侧严格互斥、完整覆盖 UI_POLICY_GROUP_IDS 且不含先知参考 G5_ORACLE；
 * 2. 验证按场景可比性限制（如 S5 仅限 G3_FQ，S6 排除 G3_FQ，S3 禁止参与内存策略对比）；
 * 3. 验证“一键固有方案 + 自主微调”仲裁：具备可比性时按用户自选执行，不具备可比性时回退对应固有方案并给出中文原因。
 */
import { describe, expect, test } from 'vitest';
import { UI_POLICY_GROUP_IDS } from '../../../03_成员_内存管理与寿命策略/src/core/policy';
import {
  COMPARE_SCENARIO_IDS, SCENARIO_COMPARE_RULES, STANDARD_COMPARE_PRESETS,
  checkPairComparability, resolveCompareSelection,
} from '../../src/ui/compare_presets';
import { buildCompareConclusion, partitionView3Policies, policyOptionsHtml } from '../../src/ui/view3';
import type { MetricsSnapshot } from '../../../01_组长_架构与内核/src/core/types';

describe('视图三左右对比策略严格分列与可比性仲裁', () => {
  test('普通对照侧与自研新算法侧严格互斥、零漏项且不含先知参考', () => {
    const part = partitionView3Policies();
    const leftIds = [
      ...part.baselineClassic.map((p) => p.groupId),
      ...part.baselineControl.map((p) => p.groupId),
    ];
    const rightIds = [
      ...part.oursPrimary.map((p) => p.groupId),
      ...part.oursAblations.map((p) => p.groupId),
    ];

    expect(leftIds).toEqual(['G1_FF', 'G2_BF', 'C1_NF', 'C2_WF', 'C3_QF', 'G3_FQ', 'G6_SITE_ONLY']);
    expect(rightIds).toEqual([
      'G4_OURS',
      'A1_NO_PROFILE', 'A2_NO_BEHAV', 'A3_NO_ANCHOR', 'A4_NO_CLUSTER', 'A5_NO_COMPACT',
    ]);

    const leftSet = new Set(leftIds);
    const rightSet = new Set(rightIds);
    for (const id of leftIds) {
      expect(rightSet.has(id)).toBe(false);
    }
    const union = new Set([...leftSet, ...rightSet]);
    expect(union.size).toBe(UI_POLICY_GROUP_IDS.length);
    for (const id of UI_POLICY_GROUP_IDS) {
      expect(union.has(id)).toBe(true);
    }
    expect(union.has('G5_ORACLE')).toBe(false);
  });

  test('生成的左右 HTML 选项文本严格隔离，并支持按场景收口过滤', () => {
    const leftHtml = policyOptionsHtml('baseline');
    const rightHtml = policyOptionsHtml('ours');

    expect(leftHtml).toContain('value="G1_FF"');
    expect(leftHtml).toContain('value="C1_NF"');
    expect(leftHtml).toContain('教学基线·不计入77局矩阵');
    expect(leftHtml).not.toContain('value="G4_OURS"');
    expect(leftHtml).not.toContain('G5_ORACLE');

    expect(rightHtml).toContain('value="G4_OURS"');
    expect(rightHtml).not.toContain('value="G1_FF"');
    expect(rightHtml).not.toContain('G5_ORACLE');

    // S5 中保留全部普通候选策略以便手动测试拦截，但明确把固定配额 G3_FQ 放在可比分组、把全局混放标注为“当前场景无对比意义”
    const s5Left = policyOptionsHtml('baseline', 'S5');
    expect(s5Left).toContain('value="G3_FQ"');
    expect(s5Left).toContain('value="G1_FF"');
    expect(s5Left).toContain('value="C2_WF"');
    expect(s5Left).toContain('当前场景可比对照');
    expect(s5Left).toContain('当前场景无对比意义');

    // S3 已被排除出允许的可比场景清单
    expect((COMPARE_SCENARIO_IDS as readonly string[]).includes('S3')).toBe(false);
  });

  test('仲裁逻辑：具备可比性时尊重用户手动自选，不具备可比性时自动回退固有方案', () => {
    // 1. 先选了 S2 固有方案 1，再在 S2 内自主微调成 C2_WF vs A5_NO_COMPACT：具有可比性 -> 按自选执行并切为 custom
    const validTweak = resolveCompareSelection({
      scenarioId: 'S2',
      baselinePolicy: 'C2_WF',
      oursPolicy: 'A5_NO_COMPACT',
      durationTicks: 40000,
      fallbackPresetId: 'exp_h1_interleave',
    });
    expect(validTweak.usedFallback).toBe(false);
    expect(validTweak.baselinePolicy).toBe('C2_WF');
    expect(validTweak.oursPolicy).toBe('A5_NO_COMPACT');
    expect(validTweak.presetValue).toBe('custom');
    expect(validTweak.durationTicks).toBe(40000);

    // 2. 在 S2 曾选 G1_FF，随后把场景切成 S5：S5 下 G1_FF 与本方案无可比性 -> 自动回退 S5 固有方案（G3_FQ vs G4_OURS）
    const invalidS5 = resolveCompareSelection({
      scenarioId: 'S5',
      baselinePolicy: 'G1_FF',
      oursPolicy: 'G4_OURS',
      durationTicks: 20000,
      fallbackPresetId: 'exp_h1_interleave',
    });
    expect(invalidS5.usedFallback).toBe(true);
    expect(invalidS5.scenarioId).toBe('S5');
    expect(invalidS5.baselinePolicy).toBe('G3_FQ');
    expect(invalidS5.oursPolicy).toBe('G4_OURS');
    expect(invalidS5.presetValue).toBe('exp_h2_surge');
    expect(invalidS5.fallbackReason).toContain('G1_FF');

    // 3. 在 S6 自主选 G1_FF vs G4_OURS（S6 允许与 G1/G2 对比）-> 尊重自选；若选 G3_FQ -> 回退固有 3（G6_SITE_ONLY vs G4_OURS）
    const validS6 = resolveCompareSelection({
      scenarioId: 'S6',
      baselinePolicy: 'G1_FF',
      oursPolicy: 'G4_OURS',
      durationTicks: 20000,
      fallbackPresetId: 'exp_h3_phase',
    });
    expect(validS6.usedFallback).toBe(false);
    expect(validS6.baselinePolicy).toBe('G1_FF');
    expect(validS6.presetValue).toBe('custom');

    const invalidS6 = resolveCompareSelection({
      scenarioId: 'S6',
      baselinePolicy: 'G3_FQ',
      oursPolicy: 'G4_OURS',
      durationTicks: 20000,
      fallbackPresetId: 'exp_h3_phase',
    });
    expect(invalidS6.usedFallback).toBe(true);
    expect(invalidS6.baselinePolicy).toBe('G6_SITE_ONLY');
    expect(invalidS6.presetValue).toBe('exp_h3_phase');

    // 4. 误传非对比场景 S3 -> 回退到原激活的 fallbackPresetId
    const invalidS3 = resolveCompareSelection({
      scenarioId: 'S3',
      baselinePolicy: 'G1_FF',
      oursPolicy: 'G4_OURS',
      durationTicks: 20000,
      fallbackPresetId: 'exp_h3_phase',
    });
    expect(invalidS3.usedFallback).toBe(true);
    expect(invalidS3.scenarioId).toBe('S6');
    expect(invalidS3.presetValue).toBe('exp_h3_phase');

    // 5. 所有 4 个标准固化方案本身必须通过可比性自检
    for (const p of STANDARD_COMPARE_PRESETS) {
      expect(checkPairComparability(p.scenarioId, p.baselinePolicy, p.oursPolicy).comparable).toBe(true);
      expect(SCENARIO_COMPARE_RULES[p.scenarioId].allowedBaselines).toContain(p.baselinePolicy);
      expect(SCENARIO_COMPARE_RULES[p.scenarioId].allowedOurs).toContain(p.oursPolicy);
    }
  });

  test('实时对比结论生成：根据指标优劣客观判定胜出方与成本权衡', () => {
    const baseMetrics: MetricsSnapshot = {
      durationTicks: 20000,
      freePoolFrames: 1500,
      avgFreePoolPermille: 400,
      poolEmptyTimePermille: 0,
      admissionRatePermille: 1000,
      oomRejectCount: 0,
      initialStarveCount: 0,
      initialStarveSmall: 0,
      initialStarveBig: 0,
      oomRejectSmall: 0,
      oomRejectBig: 0,
      completedTaskCount: 1000,
      blocksFreedCount: 5000,
      meanStrandedBytes: 180000,
      strandedByteTicksPerFreedBlock: 2000,
      phaseFlipLag1Ticks: -1,
      phaseFlipLag2Ticks: -1,
      phaseFlipLagMeanTicks: -1,
      strandedWastePermille: 10,
      retainedPagePermille: 180,
      sizeRoundingWasteBytes: 0,
      slabPagesRecycled: 2500,
      pageRecycleCount: 4000,
      movedSlots: 0,
      compactCpuTicksSpent: 0,
      contextSwitchCount: 8000,
      ultSwitchCount: 0,
      kernelDebtTicksTotal: 0,
      carrierBlockCascadeTicks: 0,
      crossThreadFreeCount: 0,
      interruptCount: 0,
      deadlineMissCount: 0,
      abnormalLockExitCount: 0,
      invalidFreeCount: 0,
      invalidLockOpCount: 0,
      kernelStackPagesUsed: 200,
      kernelSharedPageCount: 0,
      busyFreeCount: 0,
      stackPagesInInfrastructurePool: 200,
      spawnStarveRetryTicks: 0,
      spawnPendingAtEnd: 0,
    };

    const pending = buildCompareConclusion({
      scenarioId: 'S2',
      tick: 0,
      durationTicks: 20000,
      leftName: 'G1 FF',
      rightName: 'G4 本方案',
      leftMetrics: baseMetrics,
      rightMetrics: baseMetrics,
    });
    expect(pending.verdict).toBe('pending');

    const spaceTradeOff = buildCompareConclusion({
      scenarioId: 'S2',
      tick: 20000,
      durationTicks: 20000,
      leftName: 'G1 FF',
      rightName: 'G4 本方案',
      leftMetrics: baseMetrics,
      rightMetrics: {
        ...baseMetrics,
        meanStrandedBytes: 135000,
        retainedPagePermille: 105,
        slabPagesRecycled: 4100,
        movedSlots: 420,
        compactCpuTicksSpent: 840,
      },
    });
    expect(spaceTradeOff.verdict).toBe('mixed');
    expect(spaceTradeOff.badgeText).toContain('空间↑ 时间↓');

    const bothBetter = buildCompareConclusion({
      scenarioId: 'S2',
      tick: 20000,
      durationTicks: 20000,
      leftName: 'G1 FF',
      rightName: 'G4 本方案',
      leftMetrics: {
        ...baseMetrics,
        initialStarveCount: 25,
      },
      rightMetrics: {
        ...baseMetrics,
        initialStarveCount: 0,
        meanStrandedBytes: 135000,
        strandedByteTicksPerFreedBlock: 1400,
        retainedPagePermille: 105,
        slabPagesRecycled: 4100,
        movedSlots: 120,
        compactCpuTicksSpent: 240,
      },
    });
    expect(bothBetter.verdict).toBe('right');
    expect(bothBetter.badgeText).toContain('时空效率双提升');
    expect(bothBetter.summaryText).toContain('空间效率与时间效率双提升');
    expect(bothBetter.dimensions.length).toBe(6);
    expect(bothBetter.scoreSummary).toContain('6 大维度（20 项指标）');
    expect(bothBetter.dimensions.join('\n')).toContain('阻断长短寿混放卡死');
    expect(bothBetter.dimensions.join('\n')).toContain('调度切换开销');
  });
});
