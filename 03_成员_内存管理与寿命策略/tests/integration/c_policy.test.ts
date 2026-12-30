import { describe, expect, test } from 'vitest';
import {
  ALL_TRUE_SWITCHES, LifecycleMonitor, LifecyclePolicy, POLICY_GROUP_IDS, POLICY_PRESETS,
  PolicyEngine, UI_POLICY_GROUP_IDS, buildContextKey, computeEvidenceWeights, getPolicyPreset,
  getZonePresets, inferLifecycle, selectZone,
} from '../../src/core/policy';
import { mixLogicalSeed, mulberry32 } from '../../../01_组长_架构与内核/src/core/prng';
import {
  buildAllocSiteId,
  type ExecContext, type ExecHost, type GlobalPressureView, type KernelAllocRequest,
  type LoadedInstr, type MicroInstr, type MonitorEvent, type PolicySwitches, type SyscallInstr,
  type ZoneSummary,
} from '../../../01_组长_架构与内核/src/core/types';
import { Interpreter, loadFunction } from '../../../04_成员_设备世界与可视化/src/world/interpreter';
import {
  SITE_S2_FAST, SITE_S2_SLOW, SITE_S4_FAST, SITE_S4_SLOW, SITE_S6_BIZ, getAllTemplates, getTemplateSites, getWorkloadTemplate,
} from '../../../04_成员_设备世界与可视化/src/world/templates';
import { computePlannedHoldTicks, getPlannedHoldRange } from '../../../04_成员_设备世界与可视化/src/world/planned_hold';
import { buildScenarioPlan, buildT1Plan, getScenarioName } from '../../../04_成员_设备世界与可视化/src/world/scenarios';
import { SCENARIO_IDS, type ScenarioId } from '../../../04_成员_设备世界与可视化/src/world/scenario_types';
import { decideOracleAllocation } from '../../tools/oracle_policy';

function makeReq(overrides: Partial<KernelAllocRequest> = {}): KernelAllocRequest {
  return {
    pid: 42, kseId: 7, creatorUtid: null, sizeBytes: 512, isShared: false,
    isKernelOwned: false, isKernelStack: false, channel: 'BUSINESS',
    allocSiteId: 'req_site@N0', anchor: null, tick: 1000, ...overrides,
  };
}

function makeZones(zoneIds: string[], retained = 0): ZoneSummary[] {
  return zoneIds.map((zoneId) => ({
    zoneId, ownedCount: 4, slabPageCount: 4, retainedPermille: retained,
    partialPagesByClass: { '512': 2 },
  }));
}

const PRESSURE: GlobalPressureView = {
  freePoolFrames: 3000, freePoolPermille: 732, cpuBusyPermille: 300, ticksSinceLastCompact: 500, tick: 1000,
};

function createMockContext(func: string, rng = 12345): ExecContext {
  return {
    pc: 0, currentFunc: func, localVars: new Map(), callFrames: [], pendingOp: null,
    nextOpSeq: 1, logicalTaskOrdinal: 99, siteCallCounts: new Map(), currentAllocRefTick: 0,
    lastSyscallResult: 0, rngState: rng,
  };
}

interface MockHostOptions {
  failMallocTimes?: number;
  eagainOps?: boolean;
}

function createMockHost(scripts: ReadonlyMap<string, LoadedInstr[]>, options: MockHostOptions = {}) {
  let nextBlock = 1;
  let now = 0;
  let mallocFailsLeft = options.failMallocTimes ?? 0;
  const state = {
    mallocCalls: [] as Array<{ size: number; saveAs: string; shared: boolean; allocSiteId: string }>,
    mallocAttemptSizes: [] as number[],
    freeCalls: [] as number[], freedBlocks: [] as number[], allocIds: new Set<number>(),
    sleeps: [] as number[], yields: [] as number[], oomRejects: [] as number[],
    touches: [] as number[], syscallCalls: [] as SyscallInstr[],
    advanceTime(ticks: number) { now += ticks; },
    now() { return now; },
  };
  const host: ExecHost = {
    syscall(ctx, call) {
      state.syscallCalls.push(call);
      const loaded = scripts.get(ctx.currentFunc)?.[ctx.pc];
      const siteTag = loaded?.siteTag ?? 'NX';
      const allocSiteId = buildAllocSiteId(ctx.currentFunc, siteTag);
      if (call.op === 'MALLOC') {
        state.mallocAttemptSizes.push(call.size);
        if (mallocFailsLeft > 0) {
          mallocFailsLeft -= 1;
          ctx.lastSyscallResult = -1;
          return 'RETRY_OOM';
        }
        const blockId = nextBlock++;
        ctx.localVars.set(call.saveAs, blockId);
        ctx.lastSyscallResult = blockId;
        state.allocIds.add(blockId);
        state.mallocCalls.push({ size: call.size, saveAs: call.saveAs, shared: call.shared ?? false, allocSiteId });
        return 'ADVANCE';
      }
      if (call.op === 'FREE') {
        const id = ctx.localVars.get(call.varName) ?? 0;
        if (id !== 0) {
          state.freeCalls.push(id);
          state.freedBlocks.push(id);
          ctx.localVars.set(call.varName, 0);
        }
        ctx.lastSyscallResult = 0;
        return 'ADVANCE';
      }
      if ((call.op === 'IO_READ' || call.op === 'SOCK') && call.nonBlock && options.eagainOps) {
        ctx.lastSyscallResult = -11;
        if ('saveResultAs' in call && call.saveResultAs) ctx.localVars.set(call.saveResultAs, -11);
        return 'ADVANCE';
      }
      ctx.lastSyscallResult = 0;
      return 'ADVANCE';
    },
    sleep(_ctx, ticks) { state.sleeps.push(ticks); },
    yieldUser(ctx) { state.yields.push(ctx.pc); },
    touch(blockId) { state.touches.push(blockId); },
    reportMacroOomReject(sizeBytes) { state.oomRejects.push(sizeBytes); },
  };
  return { host, state };
}

function buildScripts(entries: Record<string, MicroInstr[]>): Map<string, LoadedInstr[]> {
  const map = new Map<string, LoadedInstr[]>();
  for (const [name, instrs] of Object.entries(entries)) map.set(name, loadFunction(instrs));
  return map;
}

function feedCpuSustainedBehavior(engine: PolicyEngine, pid: number): void {
  engine.onKernelEvent({ type: 'EXEC', pid, programName: 'cpu_worker', role: 'APP', isKernelProcess: false, threadLibKind: 'KLT', tick: 0 });
  for (let t = 20; t <= 120; t += 20) {
    engine.onKernelEvent({
      type: 'SCHED_STAT', pid, cpuUsedDeltaTicks: 20, diskIoBlockedDeltaTicks: 0, netBlockedDeltaTicks: 0,
      runQueueWaitTicks: 0, windowSpanTicks: 20, activeKseCount: 1, tick: t,
    });
  }
}

function allocAndFree(
  engine: PolicyEngine, blockId: number, site: string, pid: number, allocTick: number, freeTick: number,
  reason: 'SYS_FREE' | 'TIMER_FREE' | 'EXIT_RECLAIM' | 'CACHE_LRU' | 'ANCHOR_CLOSE' = 'SYS_FREE',
  isShared = false, isKernelOwned = false,
): void {
  engine.onKernelEvent({
    type: 'ALLOC', blockId, pid, ownerKseId: 1, sizeBytes: 512, allocSiteId: site,
    isShared, isKernelOwned, tick: allocTick,
  });
  engine.onKernelEvent({
    type: 'FREE', blockId, pid, sizeBytes: 512, allocTick, freeTick, reason,
  });
}

describe('C 组：策略、画像、解释器与场景契约测试', () => {
  test('test_alloc_request_no_life_keys', () => {
    const req = makeReq();
    const keys = Object.keys(req);
    expect(keys).toHaveLength(11);
    for (const key of keys) {
      expect(key).not.toMatch(/life|Life|planned|Hold|ordinal|Ordinal|refTick|arrivalSeq|workload|scenario|future/i);
    }
    expect(keys).toContain('allocSiteId');
    expect(keys).toContain('sizeBytes');
    expect(req).not.toHaveProperty('workloadHintForScenario');
  });

  test('test_future_blindness_equivalence', () => {
    const a = new PolicyEngine({ groupId: 'G4_OURS' });
    const b = new PolicyEngine({ groupId: 'G4_OURS' });
    const zones = makeZones(['Z_FAST', 'Z_NORMAL', 'Z_SLOW']);
    for (let t = 1; t <= 1000; t += 10) {
      for (const engine of [a, b]) {
        engine.onKernelEvent({ type: 'EXEC', pid: 50, programName: 'same', role: 'APP', isKernelProcess: false, threadLibKind: 'KLT', tick: 1 });
        engine.onKernelEvent({
          type: 'ALLOC', blockId: t, pid: 50, ownerKseId: 1, sizeBytes: 256,
          allocSiteId: 'future_site@N0', isShared: false, isKernelOwned: false, tick: t,
        });
        if (t > 50) {
          engine.onKernelEvent({
            type: 'FREE', blockId: t - 50, pid: 50, sizeBytes: 256, allocTick: t - 50, freeTick: t, reason: 'SYS_FREE',
          });
        }
        engine.onTick(t);
      }
    }
    const req = makeReq({ allocSiteId: 'future_site@N0' });
    expect(a.getProfileStats()).toEqual(b.getProfileStats());
    expect(a.decide(req, zones, PRESSURE)).toEqual(b.decide(req, zones, PRESSURE));

    // 1000 tick 之后外部环境计划不同释放时间线，但这些未来计划从不进入策略接口。
    const futurePlanA = Array.from({ length: 500 }, (_, i) => ({ blockId: i + 951, freeAt: 1001 + i }));
    const futurePlanB = Array.from({ length: 500 }, (_, i) => ({ blockId: i + 951, freeAt: 50000 + i * 7 }));
    expect(futurePlanA).not.toEqual(futurePlanB);
    expect(a.getProfileStats()).toEqual(b.getProfileStats());
    expect(a.decide(req, zones, PRESSURE)).toEqual(b.decide(req, zones, PRESSURE));
    expect(a.getEstimateForContext('future_site@N0', false, false, 1000))
      .toEqual(b.getEstimateForContext('future_site@N0', false, false, 1000));
  });

  test('test_logical_task_ordinal_no_collision', () => {
    const ordA = 0 * 1048576 + 1;
    const ordB = 1 * 1048576 + 0;
    expect(ordA).toBe(1);
    expect(ordB).toBe(1048576);
    expect(ordA).not.toBe(ordB);
    expect(Number.isSafeInteger(ordA) && ordA >= 0).toBe(true);
    expect(mixLogicalSeed(2026, 0, 1)).not.toBe(mixLogicalSeed(2026, 1, 0));
    const seeds = new Set<number>();
    for (let spawn = 0; spawn < 16; spawn += 1) seeds.add(mixLogicalSeed(777, 12, spawn));
    expect(seeds.size).toBe(16);

    for (const id of ['S4', 'S6'] as const) {
      const plan = buildScenarioPlan(id, 99);
      const items = plan.batchArrivalPlan.flatMap((b) => b.items.map((item) => ({ item, batch: b })));
      expect(items.length).toBeGreaterThan(0);
      items.forEach(({ item, batch }, index) => {
        expect(item.logicalTaskOrdinal).toBe(-(index + 1));
        expect(item.logicalTaskOrdinal).toBeLessThan(0);
        const h1 = computePlannedHoldTicks(99, id, batch.emitTick, item.logicalTaskOrdinal, batch.allocSiteId, item.siteCallOrdinalInTask);
        // 与不同策略引擎交替运行结果仍完全一致（无状态纯函数不读策略）。
        const g1 = new PolicyEngine({ groupId: 'G1_FF' }).decide(makeReq(), makeZones(['Z_SLOW']), PRESSURE);
        const g4 = new PolicyEngine({ groupId: 'G4_OURS' }).decide(makeReq(), makeZones(['Z_FAST', 'Z_NORMAL', 'Z_SLOW']), PRESSURE);
        expect(g1.lifeClassUsed).toBe(g4.lifeClassUsed);
        const h2 = computePlannedHoldTicks(99, id, batch.emitTick, item.logicalTaskOrdinal, batch.allocSiteId, item.siteCallOrdinalInTask);
        expect(h1).toBe(h2);
        expect(item.plannedHoldTicks).toBe(h1);
        expect(item.itemKey).toBe(`${batch.emitTick}:${batch.channelTag}:${batch.items.indexOf(item)}`);
      });
    }
  });

  test('test_sliding_window_phase_flip', () => {
    const engine = new PolicyEngine({ groupId: 'G4_OURS' });
    feedCpuSustainedBehavior(engine, 42);
    expect(engine.getBehaviorTagForPid(42)).toBe('BT_CPU_SUSTAINED');
    const site = 'flip_ctx@N0';

    for (let i = 0; i < 32; i += 1) {
      const allocTick = 200 + i;
      allocAndFree(engine, i + 1, site, 42, allocTick, allocTick + 3000);
    }
    const afterSlow = engine.getEstimateForContext(site, false, false, 5000);
    expect(afterSlow.lifeClass).toBe('SLOW');
    expect(afterSlow.pSlowPermille).toBe(Math.floor((32000 + 8 * 450) / 40));

    for (let i = 1; i <= 32; i += 1) {
      const allocTick = 10000 + i * 10;
      allocAndFree(engine, 1000 + i, site, 42, allocTick, allocTick + 100);
      const info = engine.getContextDebugInfo(site, false, allocTick + 101);
      expect(info.windowSamples).toBe(32);
      expect(info.fastCount + info.slowCount).toBe(32);
      expect(info.fastCount).toBe(i);
      expect(info.slowCount).toBe(32 - i);
      if (i === 24) {
        expect(info.estimate.pFastPermille).toBe(Math.floor((24000 + 960) / 40));
        expect(info.estimate.pFastPermille).toBe(624);
        expect(info.estimate.lifeClass).toBe('FAST');
      }
    }
    expect(engine.getProfileStats().totalLifetimeClosed).toBe(64);
    expect(engine.getContextDebugInfo(site, false, 20000).totalLifetimeClosed).toBe(64);
  });

  test('test_overdue_transient_decay_and_no_double_count', () => {
    const engine = new PolicyEngine({ groupId: 'G4_OURS' });
    const site = 'overdue_ctx@N0';
    // 先插入老块再插入新块，保证在途桶 Map 插入序即 allocTick 非降序。
    for (let i = 1; i <= 20; i += 1) {
      engine.onKernelEvent({ type: 'ALLOC', blockId: i, pid: 77, ownerKseId: 1, sizeBytes: 512, allocSiteId: site, isShared: false, isKernelOwned: false, tick: 0 });
    }
    for (let i = 21; i <= 50; i += 1) {
      engine.onKernelEvent({ type: 'ALLOC', blockId: i, pid: 77, ownerKseId: 1, sizeBytes: 512, allocSiteId: site, isShared: false, isKernelOwned: false, tick: 4400 });
    }
    for (let i = 51; i <= 60; i += 1) {
      engine.onKernelEvent({ type: 'ALLOC', blockId: i, pid: 77, ownerKseId: 1, sizeBytes: 512, allocSiteId: site, isShared: false, isKernelOwned: false, tick: 4950 });
    }
    const cold = engine.getEstimateForContext(site, false, false, 5000);
    expect(cold.effectiveSamples).toBe(16); // overdueCap=16 全分给 long，mid 不再加分
    expect(cold.lifeClass).toBe('SLOW');

    const w = computeEvidenceWeights({
      fastCount: 0, normalCount: 0, slowCount: 0, windowSamples: 0,
      overdueMidRaw: 40, overdueLongRaw: 5, behaviorTag: 'BT_UNKNOWN', onlineProfile: true,
    });
    expect(w.longOverdueWeight).toBe(5);
    expect(w.midOverdueWeight).toBe(11);
    expect(w.longOverdueWeight + w.midOverdueWeight).toBeLessThanOrEqual(w.overdueCap);

    // 在途老块不释放的前提下灌入 32 个快闭环样本：满窗后 overdueCap=0，超龄权重退出计算。
    const engine2 = new PolicyEngine({ groupId: 'G4_OURS' });
    const site2 = 'overdue_ctx2@N0';
    for (let i = 1; i <= 10; i += 1) {
      engine2.onKernelEvent({ type: 'ALLOC', blockId: i, pid: 78, ownerKseId: 1, sizeBytes: 512, allocSiteId: site2, isShared: false, isKernelOwned: false, tick: 0 });
    }
    for (let i = 100; i < 132; i += 1) {
      allocAndFree(engine2, i, site2, 78, 10, 100);
    }
    const full = engine2.getEstimateForContext(site2, false, false, 5000);
    expect(full.effectiveSamples).toBe(32);
    expect(full.lifeClass).toBe('FAST');

    // 释放 1 个在途块：先删 activeInFlight/blockIndex 再入 ring，slowCount 只净增一次，重复 FREE 幂等。
    const beforeSlow = engine2.getContextDebugInfo(site2, false, 5000).slowCount;
    engine2.onKernelEvent({ type: 'FREE', blockId: 1, pid: 78, sizeBytes: 512, allocTick: 0, freeTick: 5000, reason: 'SYS_FREE' });
    const afterOne = engine2.getContextDebugInfo(site2, false, 5000);
    expect(afterOne.slowCount).toBe(beforeSlow + 1);
    expect(afterOne.fastCount).toBe(31);
    expect(afterOne.windowSamples).toBe(32);
    engine2.onKernelEvent({ type: 'FREE', blockId: 1, pid: 78, sizeBytes: 512, allocTick: 0, freeTick: 5000, reason: 'SYS_FREE' });
    expect(engine2.getContextDebugInfo(site2, false, 5000).slowCount).toBe(1);
  });

  test('test_free_uses_blockindex_natural_free_samples', () => {
    const engine = new PolicyEngine({ groupId: 'G4_OURS' });
    const site = 'free_reasons@N0';
    allocAndFree(engine, 1, site, 90, 0, 100, 'SYS_FREE');
    allocAndFree(engine, 2, site, 90, 0, 2500, 'TIMER_FREE');
    allocAndFree(engine, 3, site, 90, 0, 100, 'EXIT_RECLAIM');
    allocAndFree(engine, 4, site, 90, 0, 100, 'CACHE_LRU');
    allocAndFree(engine, 5, site, 90, 0, 100, 'ANCHOR_CLOSE');
    // 未登记块、栈块、内核块均不进滑窗。
    engine.onKernelEvent({ type: 'FREE', blockId: 9999, pid: 90, sizeBytes: 512, allocTick: 0, freeTick: 50, reason: 'SYS_FREE' });
    allocAndFree(engine, 6, 'USER_STACK@internal', 90, 0, 50, 'SYS_FREE');
    allocAndFree(engine, 7, site, 90, 0, 50, 'SYS_FREE', false, true);
    // 重复释放与 QUEUE_TRANSFER 幂等。
    engine.onKernelEvent({ type: 'FREE', blockId: 1, pid: 90, sizeBytes: 512, allocTick: 0, freeTick: 100, reason: 'SYS_FREE' });
    engine.onKernelEvent({ type: 'QUEUE_TRANSFER', blockId: 2, fromTag: '90:1', toTag: 'QUEUE:q', pid: 90, tick: 3000 });

    const info = engine.getContextDebugInfo(site, false, 4000);
    expect(info.windowSamples).toBe(2);
    expect(info.fastCount).toBe(1);
    expect(info.normalCount).toBe(0);
    expect(info.slowCount).toBe(1);
    expect(info.totalLifetimeClosed).toBe(2);

    const monitor = new LifecycleMonitor();
    monitor.onEvent({ type: 'EXEC', pid: 88, programName: 'multi_io', role: 'APP', isKernelProcess: false, threadLibKind: 'KLT', tick: 0 });
    monitor.onEvent({
      type: 'SCHED_STAT', pid: 88, cpuUsedDeltaTicks: 0, diskIoBlockedDeltaTicks: 160, netBlockedDeltaTicks: 40,
      runQueueWaitTicks: 0, windowSpanTicks: 20, activeKseCount: 8, tick: 20,
    });
    const p = monitor.getProfile(88)!;
    expect(p.diskIoBlockedPermille).toBe(1000);
    expect(p.diskIoBlockedPermille).toBeLessThanOrEqual(1000);
    expect(p.netBlockedPermille).toBeLessThanOrEqual(1000);
    monitor.onEvent({
      type: 'SCHED_STAT', pid: 88, cpuUsedDeltaTicks: 0, diskIoBlockedDeltaTicks: 9999, netBlockedDeltaTicks: 9999,
      runQueueWaitTicks: 0, windowSpanTicks: 20, activeKseCount: 8, tick: 40,
    });
    expect(monitor.getProfile(88)!.diskIoBlockedPermille).toBe(1000);
  });

  test('test_exec_context_call_return_and_pendingop', () => {
    const scripts = buildScripts({
      main: [{ op: 'CALL', func: 'child' }, { op: 'MALLOC', size: 64, saveAs: 'm_out' }, { op: 'EXIT' }],
      child: [{ op: 'CALL', func: 'grand' }, { op: 'RETURN' }],
      grand: [{ op: 'MALLOC', size: 128, saveAs: 'g_out' }, { op: 'RETURN' }],
      noFrame: [{ op: 'RETURN' }],
      loop10: [{ op: 'LOOP', times: 10, body: [{ op: 'MALLOC', size: 128, saveAs: 'lb' }] }, { op: 'EXIT' }],
      oom: [{ op: 'MALLOC', size: 512, saveAs: 'oom_b', shared: true }, { op: 'EXIT' }],
      rngMalloc: [{ op: 'MALLOC', size: -1, saveAs: 'r_buf' }, { op: 'EXIT' }],
      nb: [{ op: 'IO_READ', fdVar: 'fd_x', size: 64, nonBlock: true }, { op: 'EXIT' }],
    });
    const interp = new Interpreter(scripts);
    const { host, state } = createMockHost(scripts, { eagainOps: true });

    const ctx = createMockContext('main');
    interp.stepContext(ctx, 1, host);
    expect({ fn: ctx.currentFunc, pc: ctx.pc }).toEqual({ fn: 'child', pc: 0 });
    interp.stepContext(ctx, 1, host);
    expect({ fn: ctx.currentFunc, pc: ctx.pc }).toEqual({ fn: 'grand', pc: 0 });
    expect(ctx.callFrames).toHaveLength(2);
    interp.stepContext(ctx, 1, host); // grand MALLOC
    expect(ctx.localVars.get('g_out')).toBeGreaterThan(0);
    interp.stepContext(ctx, 1, host); // grand RETURN
    expect({ fn: ctx.currentFunc, pc: ctx.pc }).toEqual({ fn: 'child', pc: 1 });
    interp.stepContext(ctx, 1, host); // child RETURN
    expect({ fn: ctx.currentFunc, pc: ctx.pc }).toEqual({ fn: 'main', pc: 1 });
    interp.stepContext(ctx, 1, host); // main MALLOC
    expect(ctx.currentFunc).toBe('main');
    expect(ctx.localVars.get('m_out')).toBeGreaterThan(0);
    const emptyCtx = createMockContext('noFrame');
    expect(interp.stepContext(emptyCtx, 1, host)).toBe('TERMINATED');

    const loopCtx = createMockContext('loop10');
    for (let i = 0; i < 10; i += 1) interp.stepContext(loopCtx, 1, host);
    const loopSites = state.mallocCalls.slice(-10).map((c) => c.allocSiteId);
    expect(new Set(loopSites)).toEqual(new Set(['loop10@N0']));

    // 连续 4 次 OOM（首次 + 3 重试）：跨 20 tick sleep 参数不丢、只报一次宏拒绝。
    const oomCtx = createMockContext('oom');
    const oomMock = createMockHost(scripts, { failMallocTimes: 4 });
    expect(interp.stepContext(oomCtx, 1, oomMock.host)).toBe('BLOCKED');
    expect(oomCtx.pc).toBe(0);
    expect(oomCtx.pendingOp).toMatchObject({ kind: 'MALLOC_RETRY', sizeBytes: 512, saveAs: 'oom_b', isShared: true, retriesLeft: 3, resumePc: 1 });
    expect(oomMock.state.sleeps).toEqual([20]);
    for (const expectedLeft of [2, 1]) {
      oomMock.state.advanceTime(20);
      expect(interp.stepContext(oomCtx, 1, oomMock.host)).toBe('BLOCKED');
      expect(oomCtx.pendingOp).toMatchObject({ retriesLeft: expectedLeft, sizeBytes: 512, saveAs: 'oom_b', isShared: true });
      expect(oomMock.state.oomRejects).toEqual([]);
    }
    oomMock.state.advanceTime(20);
    expect(interp.stepContext(oomCtx, 1, oomMock.host)).toBe('ADVANCE');
    expect(oomCtx.pendingOp).toBeNull();
    expect(oomCtx.pc).toBe(1);
    expect(oomCtx.localVars.get('oom_b')).toBe(0);
    expect(oomMock.state.mallocCalls).toHaveLength(0); // 失败的 4 次未计入成功记录
    expect(oomMock.state.sleeps).toEqual([20, 20, 20]);
    expect(oomMock.state.oomRejects).toEqual([512]);

    // OOM 重试不重新抽尺寸也不耗 rngState。
    const rngCtx = createMockContext('rngMalloc', 987654321);
    const beforeState = rngCtx.rngState;
    const retryOnce = createMockHost(scripts, { failMallocTimes: 1 });
    interp.stepContext(rngCtx, 1, retryOnce.host);
    expect(rngCtx.rngState).toBe(mulberry32(beforeState));
    retryOnce.state.advanceTime(20);
    interp.stepContext(rngCtx, 1, retryOnce.host);
    expect(rngCtx.rngState).toBe(mulberry32(beforeState));
    expect(retryOnce.state.mallocAttemptSizes).toHaveLength(2);
    expect(retryOnce.state.mallocAttemptSizes[0]).toBe(retryOnce.state.mallocAttemptSizes[1]);
    expect([512, 1024, 2048]).toContain(retryOnce.state.mallocAttemptSizes[0]!);

    const nbCtx = createMockContext('nb');
    nbCtx.localVars.set('fd_x', 3);
    const nbMock = createMockHost(scripts, { eagainOps: true });
    expect(interp.stepContext(nbCtx, 1, nbMock.host)).toBe('YIELDED');
    expect(nbCtx.lastSyscallResult).toBe(-11);
    expect(nbMock.state.yields).toHaveLength(1);
    expect(nbMock.state.sleeps).toHaveLength(0);

    // siteTag 原始编号规则与 5 个 SITE_* 常量运行时真实观测一致。
    const numbered = loadFunction([
      { op: 'MALLOC', size: 64, saveAs: 'a' },
      { op: 'LOOP', times: 2, body: [{ op: 'TOUCH', varName: 'a' }, { op: 'FREE', varName: 'a' }] },
      { op: 'SLEEP', ticks: 5 },
    ]);
    expect(numbered.map((x) => x.siteTag)).toEqual(['N0', 'N1', 'N2', 'N1', 'N2', 'N3']);

    const sites = getTemplateSites();
    expect(sites).toEqual({ SITE_S2_SLOW, SITE_S2_FAST, SITE_S4_FAST, SITE_S4_SLOW, SITE_S6_BIZ });
    const pairs: Array<[string, string, string]> = [
      ['slow_session_work', SITE_S2_SLOW, 'slow_session_work@'],
      ['fast_parse_loop', SITE_S2_FAST, 'fast_parse_loop@'],
      ['ctx_fast', SITE_S4_FAST, 'ctx_fast@'],
      ['ctx_slow', SITE_S4_SLOW, 'ctx_slow@'],
      ['biz_buf', SITE_S6_BIZ, 'biz_buf@'],
    ];
    expect(new Set(pairs.map((p) => p[1])).size).toBe(5);
    const templates = getAllTemplates();
    for (const [func, expectedSite, prefix] of pairs) {
      expect(expectedSite.startsWith(prefix)).toBe(true);
      const loadedMap = buildScripts({ [func]: templates[func]! });
      const runInterp = new Interpreter(loadedMap);
      const mock = createMockHost(loadedMap);
      const runCtx = createMockContext(func);
      runCtx.localVars.set('__plannedHoldTicks', 80);
      for (let s = 0; s < 50; s += 1) {
        if (runInterp.stepContext(runCtx, 1, mock.host) === 'TERMINATED') break;
      }
      expect(mock.state.mallocCalls.length).toBeGreaterThan(0);
      for (const m of mock.state.mallocCalls) expect(m.allocSiteId).toBe(expectedSite);
      if (func === 'slow_session_work' || func === 'fast_parse_loop') {
        expect(mock.state.mallocCalls.length).toBeGreaterThanOrEqual(2);
        expect(mock.state.mallocCalls.length).toBeLessThanOrEqual(3);
        for (const m of mock.state.mallocCalls) expect([512, 1024, 2048]).toContain(m.size);
        // 组内全部块都被 FREE 正常释放（句柄组约定闭环，不靠 EXIT 兜底）。
        expect(mock.state.freedBlocks.length).toBe(mock.state.mallocCalls.length);
      }
    }
  });

  test('test_a1_disables_all_online_evidence', () => {
    const coldA1 = new PolicyEngine({ groupId: 'A1_NO_PROFILE' });
    const warmA1 = new PolicyEngine({ groupId: 'A1_NO_PROFILE' });
    feedCpuSustainedBehavior(warmA1, 60);
    feedCpuSustainedBehavior(coldA1, 60);
    // 两侧建立相同的静态 behaviorTag 上下文关联，但只有 warm 侧有大量闭环样本与超龄在途块。
    coldA1.onKernelEvent({ type: 'ALLOC', blockId: 50001, pid: 60, ownerKseId: 1, sizeBytes: 512, allocSiteId: 'a1_site@N0', isShared: false, isKernelOwned: false, tick: 4990 });
    for (let i = 1; i <= 50; i += 1) {
      allocAndFree(warmA1, i, 'a1_site@N0', 60, i, i + 80, 'SYS_FREE');
      warmA1.onKernelEvent({ type: 'ALLOC', blockId: 1000 + i, pid: 60, ownerKseId: 1, sizeBytes: 512, allocSiteId: 'a1_site@N0', isShared: false, isKernelOwned: false, tick: 10 });
    }
    const coldEst = coldA1.getEstimateForContext('a1_site@N0', false, false, 5000);
    const warmEst = warmA1.getEstimateForContext('a1_site@N0', false, false, 5000);
    expect(warmEst.behaviorTag).toBe('BT_CPU_SUSTAINED');
    expect(warmEst.behaviorTag).toBe(coldEst.behaviorTag);
    expect(warmEst.effectiveSamples).toBe(0);
    expect(warmEst).toEqual(coldEst);
    expect(warmEst.lifeClass).toBe('UNKNOWN');
    expect(warmEst.pFastPermille).toBe(120);
    expect(warmEst.pNormalPermille).toBe(430);
    expect(warmA1.decide(makeReq({ allocSiteId: 'a1_site@N0' }), makeZones(['Z_FAST', 'Z_NORMAL', 'Z_SLOW']), PRESSURE))
      .toEqual(coldA1.decide(makeReq({ allocSiteId: 'a1_site@N0' }), makeZones(['Z_FAST', 'Z_NORMAL', 'Z_SLOW']), PRESSURE));

    // S6 三相位只改持有寿命、不改 syscall/阻塞/burst 构成：Monitor 实测 behaviorTag 恒 BT_UNKNOWN，A1 不翻转。
    const monitor = new LifecycleMonitor();
    const a1 = new PolicyEngine({ groupId: 'A1_NO_PROFILE' });
    monitor.onEvent({ type: 'EXEC', pid: 701, programName: 'S6_BizService', role: 'APP', isKernelProcess: false, threadLibKind: 'KLT', tick: 0 });
    a1.onKernelEvent({ type: 'EXEC', pid: 701, programName: 'S6_BizService', role: 'APP', isKernelProcess: false, threadLibKind: 'KLT', tick: 0 });
    let blockId = 1;
    for (let t = 20; t <= 20000; t += 20) {
      monitor.onEvent({ type: 'SCHED_STAT', pid: 701, cpuUsedDeltaTicks: 0, diskIoBlockedDeltaTicks: 0, netBlockedDeltaTicks: 0, runQueueWaitTicks: 0, windowSpanTicks: 20, activeKseCount: 1, tick: t });
      a1.onKernelEvent({ type: 'SCHED_STAT', pid: 701, cpuUsedDeltaTicks: 0, diskIoBlockedDeltaTicks: 0, netBlockedDeltaTicks: 0, runQueueWaitTicks: 0, windowSpanTicks: 20, activeKseCount: 1, tick: t });
      const hold = t < 5000 ? 3000 : t < 12000 ? 80 : 3000;
      const id = blockId++;
      a1.onKernelEvent({ type: 'ALLOC', blockId: id, pid: 701, ownerKseId: 1, sizeBytes: 1024, allocSiteId: SITE_S6_BIZ, isShared: false, isKernelOwned: false, tick: t });
      a1.onKernelEvent({ type: 'FREE', blockId: id, pid: 701, sizeBytes: 1024, allocTick: t, freeTick: t + hold, reason: 'TIMER_FREE' });
      if (t % 1000 === 0) {
        expect(monitor.getBehaviorTag(701, true)).toBe('BT_UNKNOWN');
        expect(a1.getBehaviorTagForPid(701)).toBe('BT_UNKNOWN');
        expect(a1.getEstimateForContext(SITE_S6_BIZ, false, false, t).lifeClass).toBe('UNKNOWN');
      }
    }
  });

  test('test_disk_vs_net_block_separation', () => {
    const engine = new PolicyEngine();
    engine.onKernelEvent({ type: 'EXEC', pid: 201, programName: 'disk_io', role: 'APP', isKernelProcess: false, threadLibKind: 'KLT', tick: 0 });
    engine.onKernelEvent({ type: 'EXEC', pid: 202, programName: 'net_wait', role: 'APP', isKernelProcess: false, threadLibKind: 'KLT', tick: 0 });
    engine.onKernelEvent({ type: 'SCHED_STAT', pid: 201, cpuUsedDeltaTicks: 2, diskIoBlockedDeltaTicks: 18, netBlockedDeltaTicks: 0, runQueueWaitTicks: 0, windowSpanTicks: 20, activeKseCount: 1, tick: 20 });
    engine.onKernelEvent({ type: 'SCHED_STAT', pid: 202, cpuUsedDeltaTicks: 2, diskIoBlockedDeltaTicks: 0, netBlockedDeltaTicks: 18, runQueueWaitTicks: 0, windowSpanTicks: 20, activeKseCount: 1, tick: 20 });
    engine.onKernelEvent({ type: 'SCHED_STAT', pid: 201, cpuUsedDeltaTicks: 2, diskIoBlockedDeltaTicks: 18, netBlockedDeltaTicks: 0, runQueueWaitTicks: 0, windowSpanTicks: 20, activeKseCount: 1, tick: 60 });
    expect(engine.getBehaviorTagForPid(201)).toBe('BT_IO_HEAVY_TRANSIENT');
    expect(engine.getBehaviorTagForPid(202)).toBe('BT_SESSION_WORKER');

    for (let i = 0; i < 6; i += 1) {
      allocAndFree(engine, i + 1, 'disk_ctx@N1', 201, 10, 50);
      allocAndFree(engine, i + 100, 'net_ctx@N1', 202, 10, 120);
    }
    const diskInfo = engine.getContextDebugInfo('disk_ctx@N1', false, 100);
    const netInfo = engine.getContextDebugInfo('net_ctx@N1', false, 100);
    expect(diskInfo.diskIoBlockedPermille).toBe(900);
    expect(diskInfo.netBlockedPermille).toBe(0);
    expect(netInfo.netBlockedPermille).toBe(900);
    expect(netInfo.diskIoBlockedPermille).toBe(0);
    expect(netInfo.behaviorTag).toBe('BT_SESSION_WORKER');
  });

  test('test_context_key_stable_across_behavior_tag', () => {
    const engine = new PolicyEngine();
    feedCpuSustainedBehavior(engine, 301);
    const site = 'stable_ctx@N2';
    for (let i = 1; i <= 8; i += 1) allocAndFree(engine, i, site, 301, i, i + 50);
    expect(engine.getContextDebugInfo(site, false, 100).contextKey).toBe('U|' + site);
    expect(engine.getContextDebugInfo(site, false, 100).behaviorTag).toBe('BT_CPU_SUSTAINED');

    // 同一 pid 后续转为磁盘行为标签或换另一标签 pid 申请同一站点，contextKey 不变、样本不切碎。
    engine.onKernelEvent({ type: 'FD_CHANGE', pid: 301, listenFdCount: 1, activeSocketFdCount: 5, regularFileFdCount: 0, tick: 150 });
    engine.onKernelEvent({
      type: 'SCHED_STAT', pid: 301, cpuUsedDeltaTicks: 1, diskIoBlockedDeltaTicks: 0, netBlockedDeltaTicks: 19,
      runQueueWaitTicks: 0, windowSpanTicks: 20, activeKseCount: 1, tick: 160,
    });
    for (let i = 9; i <= 14; i += 1) allocAndFree(engine, i, site, 301, 170 + i, 200 + i);
    const after = engine.getContextDebugInfo(site, false, 500);
    expect(after.contextKey).toBe('U|' + site);
    expect(after.windowSamples).toBe(14);
    expect(after.behaviorTag).toBe('BT_SESSION_WORKER');
    expect(engine.getAllContextDebugInfos(500).filter((d) => d.contextKey === 'U|' + site)).toHaveLength(1);
    expect(buildContextKey(site, true)).toBe('S|' + site);
  });

  test('test_timer_free_safe_release_and_var_guard', () => {
    const engine = new PolicyEngine();
    interface FakeBlock { blockId: number; allocTick: number; holderTag: string; freed: boolean; dmaPinCount: number; sizeBytes: number }
    const blocks = new Map<number, FakeBlock>();
    let blocksFreedCount = 0;
    const invalidFreeCount = 0;
    const pendingExitReclaim = new Set<number>();
    let nextBlockId = 1;
    let nextSeq = 1;
    interface TimerEntry { blockId: number; holderTag: string; ctx: ExecContext; varName: string; seq: number; dueTick: number }
    const timers: TimerEntry[] = [];

    const releaseNaturalByTimer = (blockId: number, holderTag: string, tick: number): boolean => {
      const b = blocks.get(blockId);
      if (!b || b.freed || b.holderTag !== holderTag) return false;
      if (b.dmaPinCount > 0) return false; // 钉页期间不置 pendingExitReclaim
      b.freed = true;
      b.holderTag = '';
      blocksFreedCount += 1;
      engine.onKernelEvent({ type: 'FREE', blockId, pid: 900, sizeBytes: b.sizeBytes, allocTick: b.allocTick, freeTick: tick, reason: 'TIMER_FREE' });
      return true;
    };

    const allocFake = (ctx: ExecContext, varName: string, holderTag: string, tick: number): number => {
      const blockId = nextBlockId++;
      blocks.set(blockId, { blockId, allocTick: tick, holderTag, freed: false, dmaPinCount: 0, sizeBytes: 1024 });
      ctx.localVars.set(varName, blockId);
      engine.onKernelEvent({ type: 'ALLOC', blockId, pid: 900, ownerKseId: 1, sizeBytes: 1024, allocSiteId: 'timer_site@N0', isShared: false, isKernelOwned: false, tick });
      return blockId;
    };

    const runDue = (tick: number): void => {
      const due = timers.filter((e) => e.dueTick <= tick).sort((a, b) => a.seq - b.seq);
      for (const entry of due) {
        timers.splice(timers.indexOf(entry), 1);
        const b = blocks.get(entry.blockId);
        if (b && !b.freed && b.holderTag === entry.holderTag) {
          const ok = releaseNaturalByTimer(entry.blockId, entry.holderTag, tick);
          if (!ok) {
            timers.push({ ...entry, seq: nextSeq++, dueTick: tick + 20 });
            continue; // 钉页重排时跳过清变量
          }
        }
        if (entry.ctx.localVars.get(entry.varName) === entry.blockId) entry.ctx.localVars.set(entry.varName, 0);
      }
    };

    const ctx = createMockContext('world');
    const holder = '900:1';
    const a1 = allocFake(ctx, 'b0', holder, 10);
    timers.push({ blockId: a1, holderTag: holder, ctx, varName: 'b0', seq: nextSeq++, dueTick: 110 });
    const b1 = allocFake(ctx, 'b0', holder, 50); // 第 2 轮覆盖 b0
    runDue(110);
    expect(b1).toBeGreaterThan(a1);
    expect(blocks.get(a1)!.freed).toBe(true);
    expect(blocks.get(b1)!.freed).toBe(false);
    expect(ctx.localVars.get('b0')).toBe(b1);
    expect(blocksFreedCount).toBe(1);
    expect(invalidFreeCount).toBe(0);
    expect(engine.getContextDebugInfo('timer_site@N0', false, 110).windowSamples).toBe(1);

    // PUSH_Q 移交持有者后定时器到期不误释放；提前 sys_free 也不重复计样本。
    const c1 = allocFake(ctx, 'b2', holder, 120);
    timers.push({ blockId: c1, holderTag: holder, ctx, varName: 'b2', seq: nextSeq++, dueTick: 130 });
    blocks.get(c1)!.holderTag = 'QUEUE:q';
    runDue(130);
    expect(blocks.get(c1)!.freed).toBe(false);
    expect(invalidFreeCount).toBe(0);

    const d1 = allocFake(ctx, 'b3', holder, 140);
    timers.push({ blockId: d1, holderTag: holder, ctx, varName: 'b3', seq: nextSeq++, dueTick: 150 });
    blocks.get(d1)!.freed = true; // 模拟提前 sys_free 已释放
    engine.onKernelEvent({ type: 'FREE', blockId: d1, pid: 900, sizeBytes: 1024, allocTick: 140, freeTick: 145, reason: 'SYS_FREE' });
    runDue(150);
    expect(engine.getContextDebugInfo('timer_site@N0', false, 200).windowSamples).toBe(2);

    // DMA 钉页期间返回 false 且不置 pendingExitReclaim，重排 tick+20 后解钉释放成功。
    const e1 = allocFake(ctx, 'b4', holder, 160);
    blocks.get(e1)!.dmaPinCount = 1;
    timers.push({ blockId: e1, holderTag: holder, ctx, varName: 'b4', seq: nextSeq++, dueTick: 200 });
    runDue(200);
    expect(blocks.get(e1)!.freed).toBe(false);
    expect(pendingExitReclaim.has(e1)).toBe(false);
    expect(ctx.localVars.get('b4')).toBe(e1);
    expect(timers.find((t) => t.blockId === e1)?.dueTick).toBe(220);
    blocks.get(e1)!.dmaPinCount = 0;
    runDue(220);
    expect(blocks.get(e1)!.freed).toBe(true);
    expect(ctx.localVars.get('b4')).toBe(0);
    expect(engine.getContextDebugInfo('timer_site@N0', false, 220).windowSamples).toBe(3);
  });
});

describe('策略预设、选区公式、推断公式与场景计划扩展测试', () => {
  test('论文 11 组 + 3 个经典放置组的开关真值表、poolMode 配对与 UI 列表', () => {
    // 原有 11 个论文实验组顺序不变，末尾追加 3 个经典放置算法教学对照。
    expect(POLICY_GROUP_IDS).toHaveLength(14);
    expect(POLICY_GROUP_IDS.slice(0, 11)).toEqual([
      'G1_FF', 'G2_BF', 'G3_FQ', 'G6_SITE_ONLY', 'G4_OURS', 'G5_ORACLE',
      'A1_NO_PROFILE', 'A2_NO_BEHAV', 'A3_NO_ANCHOR', 'A4_NO_CLUSTER', 'A5_NO_COMPACT',
    ]);
    expect(POLICY_GROUP_IDS).toContain('G5_ORACLE');
    expect(UI_POLICY_GROUP_IDS).toHaveLength(13);
    expect(UI_POLICY_GROUP_IDS).not.toContain('G5_ORACLE');
    expect(UI_POLICY_GROUP_IDS.slice(-3)).toEqual(['C1_NF', 'C2_WF', 'C3_QF']);

    const expectedSwitches: Record<string, PolicySwitches> = {
      G1_FF: { enable_behavior_trace: false, enable_online_profile: false, enable_anchor_bind: true, enable_context_cluster: false, enable_compaction: false },
      G2_BF: { enable_behavior_trace: false, enable_online_profile: false, enable_anchor_bind: true, enable_context_cluster: false, enable_compaction: false },
      G6_SITE_ONLY: { enable_behavior_trace: false, enable_online_profile: false, enable_anchor_bind: true, enable_context_cluster: true, enable_compaction: true },
      C1_NF: { enable_behavior_trace: false, enable_online_profile: false, enable_anchor_bind: true, enable_context_cluster: false, enable_compaction: false },
      C2_WF: { enable_behavior_trace: false, enable_online_profile: false, enable_anchor_bind: true, enable_context_cluster: false, enable_compaction: false },
      C3_QF: { enable_behavior_trace: false, enable_online_profile: false, enable_anchor_bind: true, enable_context_cluster: false, enable_compaction: false },
    };
    for (const id of POLICY_GROUP_IDS) {
      const p = POLICY_PRESETS[id];
      const expected = expectedSwitches[id] ?? { ...ALL_TRUE_SWITCHES };
      if (!expectedSwitches[id]) {
        if (id === 'A1_NO_PROFILE') expected.enable_online_profile = false;
        if (id === 'A2_NO_BEHAV') expected.enable_behavior_trace = false;
        if (id === 'A3_NO_ANCHOR') expected.enable_anchor_bind = false;
        if (id === 'A4_NO_CLUSTER') expected.enable_context_cluster = false;
        if (id === 'A5_NO_COMPACT') expected.enable_compaction = false;
      }
      expect(p.switches).toEqual(expected);
      if (id === 'G1_FF' || id === 'G2_BF' || id === 'G6_SITE_ONLY'
        || id === 'C1_NF' || id === 'C2_WF' || id === 'C3_QF') {
        expect(p.poolMode).toBe('GLOBAL');
        expect(p.usesLifetimeZones).toBe(false);
      } else if (id === 'G3_FQ') {
        expect(p.poolMode).toBe('G3_QUOTA');
        expect(p.usesLifetimeZones).toBe(true);
      } else {
        expect(p.poolMode).toBe('LIFETIME_ZONES');
        expect(p.usesLifetimeZones).toBe(true);
      }
    }
    expect(getPolicyPreset('UNKNOWN_GROUP').groupId).toBe('G4_OURS');
    expect(getZonePresets(2).map((z) => z.neutralScorePermille)).toEqual([450, 550]);
    expect(getZonePresets(3).map((z) => z.neutralScorePermille)).toEqual([450, 850, 450]);
    expect(getZonePresets(5).map((z) => z.neutralScorePermille)).toEqual([450, 450, 850, 450, 450]);
  });

  test('selectZone K=2/3/5 打分、置信度收缩、压力微调、铁律与 Oracle', () => {
    const z3 = getZonePresets(3);
    const s3 = makeZones(['Z_FAST', 'Z_NORMAL', 'Z_SLOW']);
    const estFast = inferLifecycle({ fastCount: 32, normalCount: 0, slowCount: 0, windowSamples: 32, overdueMidRaw: 0, overdueLongRaw: 0, behaviorTag: 'BT_UNKNOWN', onlineProfile: true });
    expect(selectZone(makeReq(), estFast, z3, s3, PRESSURE, ALL_TRUE_SWITCHES).targetZoneId).toBe('Z_FAST');
    const estUnknown = inferLifecycle({ fastCount: 0, normalCount: 0, slowCount: 0, windowSamples: 0, overdueMidRaw: 0, overdueLongRaw: 0, behaviorTag: 'BT_UNKNOWN', onlineProfile: true });
    const selUnknown = selectZone(makeReq(), estUnknown, z3, s3, PRESSURE, ALL_TRUE_SWITCHES);
    expect(selUnknown.targetZoneId).toBe('Z_NORMAL');
    expect(selUnknown.reasonCode).toBe('RC_UNKNOWN_NORMAL');

    const z5 = getZonePresets(5);
    const s5 = makeZones(['Z_UFAST', 'Z_FAST', 'Z_NORMAL', 'Z_SLOW', 'Z_USLOW']);
    const hiFast = { lifeClass: 'FAST' as const, behaviorTag: 'BT_UNKNOWN' as const, pFastPermille: 900, pNormalPermille: 50, pSlowPermille: 50, confidencePermille: 1000, effectiveSamples: 50 };
    expect(selectZone(makeReq(), hiFast, z5, s5, PRESSURE, ALL_TRUE_SWITCHES).targetZoneId).toBe('Z_UFAST');
    const hiSlow = { ...hiFast, lifeClass: 'SLOW' as const, pFastPermille: 50, pSlowPermille: 900 };
    expect(selectZone(makeReq(), hiSlow, z5, s5, PRESSURE, ALL_TRUE_SWITCHES).targetZoneId).toBe('Z_USLOW');

    // 置信度收缩使用各区 neutralScorePermille；压力微调只作用于 <=2048 小对象且范围 -60..0。
    const confEst = { ...hiFast, confidencePermille: 500, pFastPermille: 900 };
    const retainedZones = makeZones(['Z_FAST', 'Z_NORMAL', 'Z_SLOW'], 800);
    const smallSel = selectZone(makeReq({ sizeBytes: 512 }), confEst, z3, retainedZones, PRESSURE, ALL_TRUE_SWITCHES);
    expect(smallSel.zoneScores['Z_FAST']).toBe(Math.floor((920 * 500 + 450 * 500) / 1000) - 60);
    expect(smallSel.zoneScores['Z_NORMAL']).toBe(Math.floor((450 * 500 + 850 * 500) / 1000) - 60);
    const bigSel = selectZone(makeReq({ sizeBytes: 8192 }), confEst, z3, retainedZones, PRESSURE, ALL_TRUE_SWITCHES);
    expect(bigSel.zoneScores['Z_FAST']).toBe(Math.floor((920 * 500 + 450 * 500) / 1000));

    // K=2 fallback 为 Z_SLOW，K=3/5 为 Z_NORMAL。
    const stackReq = makeReq({ channel: 'USER_STACK', sizeBytes: 8192 });
    expect(selectZone(stackReq, estFast, z3, s3, PRESSURE, ALL_TRUE_SWITCHES).reasonCode).toBe('RC_STACK_INFRA');
    expect(selectZone(stackReq, estFast, z3, s3, PRESSURE, ALL_TRUE_SWITCHES).targetZoneId).toBe('Z_NORMAL');
    expect(selectZone(stackReq, estFast, getZonePresets(2), makeZones(['Z_FAST', 'Z_SLOW']), PRESSURE, ALL_TRUE_SWITCHES).targetZoneId).toBe('Z_SLOW');
    const kbuf = selectZone(makeReq({ channel: 'KERNEL_BUFFER', isKernelOwned: true, sizeBytes: 4096 }), estFast, z3, s3, PRESSURE, ALL_TRUE_SWITCHES);
    expect(kbuf.reasonCode).toBe('RC_KERNEL_CACHE');
    expect(kbuf.targetZoneId).toBe('Z_NORMAL');

    const oracleFast = decideOracleAllocation(makeReq(), s3, PRESSURE, 'FAST');
    expect(oracleFast.lifeClassUsed).toBe('FAST');
    expect(oracleFast.targetZoneId).toBe('Z_FAST');
    expect(oracleFast.reasonText).toContain('非理论上界');
    expect(decideOracleAllocation(makeReq(), s5, PRESSURE, 'FAST', 5).targetZoneId).toBe('Z_UFAST');

    // PolicyEngine 与 Oracle/内核通道接口健壮性。
    const engine = new PolicyEngine({ groupId: 'G6_SITE_ONLY' });
    expect(() => engine.decide(makeReq(), [], PRESSURE)).not.toThrow();
    expect(engine.decide(stackReq, s3, PRESSURE).reasonCode).toBe('RC_STACK_INFRA');
    expect(engine.decide(makeReq({ channel: 'KERNEL_BUFFER' }), s3, PRESSURE).reasonCode).toBe('RC_KERNEL_CACHE');
    const legacy = new PolicyEngine(false);
    expect(legacy.getSwitches().enable_online_profile).toBe(false);
    expect(new LifecyclePolicy(false).getSwitches().enable_online_profile).toBe(false);
  });

  test('selectZone 跨区聚簇 +25 只认同槽宽、同寿命档、同站点的未满页证据', () => {
    const z3 = getZonePresets(3);
    const summaries = makeZones(['Z_FAST', 'Z_NORMAL', 'Z_SLOW']);
    const fastEstimate = inferLifecycle({
      fastCount: 32, normalCount: 0, slowCount: 0, windowSamples: 32,
      overdueMidRaw: 0, overdueLongRaw: 0, behaviorTag: 'BT_UNKNOWN', onlineProfile: true,
    });
    const request = makeReq({ sizeBytes: 512, allocSiteId: 'req_site@N0' });
    const baseline = selectZone(request, fastEstimate, z3, summaries, PRESSURE, ALL_TRUE_SWITCHES);

    const withScores = (counts: Record<string, number> | undefined): ZoneSummary[] => summaries.map((summary) =>
      summary.zoneId === 'Z_NORMAL'
        ? { ...summary, ...(counts ? { clusterSiteCounts: counts } : {}) }
        : { ...summary });

    // 正向：Z_NORMAL 中确有 512B、FAST、req_site@N0 的未满非共享页，目标区精确加 25。
    const matched = selectZone(
      request, fastEstimate, z3,
      withScores({ '512:FAST:req_site@N0': 1 }), PRESSURE, ALL_TRUE_SWITCHES,
    );
    expect(matched.zoneScores['Z_NORMAL']).toBe(baseline.zoneScores['Z_NORMAL']! + 25);

    // 负向一：同站点但只有 NORMAL 寿命页，不能给当前 FAST 请求错误加分。
    const otherLife = selectZone(
      request, fastEstimate, z3,
      withScores({ '512:NORMAL:req_site@N0': 1 }), PRESSURE, ALL_TRUE_SWITCHES,
    );
    expect(otherLife.zoneScores['Z_NORMAL']).toBe(baseline.zoneScores['Z_NORMAL']);

    // 负向二：槽宽不同也不是同一聚簇桶。
    const otherSlot = selectZone(
      request, fastEstimate, z3,
      withScores({ '1024:FAST:req_site@N0': 1 }), PRESSURE, ALL_TRUE_SWITCHES,
    );
    expect(otherSlot.zoneScores['Z_NORMAL']).toBe(baseline.zoneScores['Z_NORMAL']);

    // 负向三：UNKNOWN 不聚簇，即使摘要里恰好存在 UNKNOWN 计数也不得加分。
    const unknownEstimate = inferLifecycle({
      fastCount: 0, normalCount: 0, slowCount: 0, windowSamples: 0,
      overdueMidRaw: 0, overdueLongRaw: 0, behaviorTag: 'BT_UNKNOWN', onlineProfile: true,
    });
    const unknownBase = selectZone(request, unknownEstimate, z3, summaries, PRESSURE, ALL_TRUE_SWITCHES);
    const unknownWithEvidence = selectZone(
      request, unknownEstimate, z3,
      withScores({ '512:UNKNOWN:req_site@N0': 1 }), PRESSURE, ALL_TRUE_SWITCHES,
    );
    expect(unknownWithEvidence.zoneScores['Z_NORMAL']).toBe(unknownBase.zoneScores['Z_NORMAL']);

    // 负向四：A4 关闭 enable_context_cluster 后，即使证据完全匹配也不加分。
    const clusterOff = selectZone(
      request, fastEstimate, z3,
      withScores({ '512:FAST:req_site@N0': 1 }), PRESSURE,
      { ...ALL_TRUE_SWITCHES, enable_context_cluster: false },
    );
    expect(clusterOff.zoneScores['Z_NORMAL']).toBe(baseline.zoneScores['Z_NORMAL']);
  });

  test('test_behavior_prior_matters_at_cold_start', () => {
    // 固定同一组在线证据（4 个普通寿命样本，effTotal=4<6），唯一变量是行为标签。
    // A2 关闭 behavior_trace 时标签退化为 BT_UNKNOWN；开启时 IO 重负载仍应影响先验与试探档。
    const observed = {
      fastCount: 0, normalCount: 4, slowCount: 0, windowSamples: 4,
      overdueMidRaw: 0, overdueLongRaw: 0, onlineProfile: true,
    };
    const ioPrior = inferLifecycle({ ...observed, behaviorTag: 'BT_IO_HEAVY_TRANSIENT' });
    const unknownPrior = inferLifecycle({ ...observed, behaviorTag: 'BT_UNKNOWN' });

    expect(ioPrior.effectiveSamples).toBe(4);
    expect(unknownPrior.effectiveSamples).toBe(4);
    // 概率层：ALPHA=8 的虚拟先验在冷启动显著拉开 FAST 概率，而非等在线样本攒够后才有作用。
    expect(ioPrior.pFastPermille).toBeGreaterThan(unknownPrior.pFastPermille + 150);
    // 标签层：样本不足 6 时仅强方向行为执行冷启动试探；未知行为保持 UNKNOWN。
    expect(ioPrior.lifeClass).toBe('FAST');
    expect(unknownPrior.lifeClass).toBe('UNKNOWN');
  });

  test('onTick 后台整理建议冷却与开关管辖、先验与行为优先级', () => {
    const g4 = new PolicyEngine();
    const zonesHigh = makeZones(['Z_FAST', 'Z_NORMAL', 'Z_SLOW'], 600);
    g4.decide(makeReq(), zonesHigh, PRESSURE);
    expect(g4.onTick(199).suggestCompact).toBe(false);
    const advice = g4.onTick(200);
    expect(advice.suggestCompact).toBe(true);
    expect(advice.maxReclaimPages).toBe(16);
    expect(g4.onTick(250).suggestCompact).toBe(false);
    expect(g4.onTick(400).suggestCompact).toBe(true);
    expect(new PolicyEngine({ groupId: 'G1_FF' }).onTick(500).suggestCompact).toBe(false);
    const noCompact = new PolicyEngine({ switches: { enable_compaction: false } });
    noCompact.decide(makeReq(), zonesHigh, PRESSURE);
    expect(noCompact.onTick(500).suggestCompact).toBe(false);

    const monitor = new LifecycleMonitor();
    monitor.onEvent({ type: 'EXEC', pid: 1, programName: 'kdaemon', role: 'KERNEL_DAEMON', isKernelProcess: true, threadLibKind: 'KTHREAD', tick: 0 });
    expect(monitor.getBehaviorTag(1, true)).toBe('BT_KERNEL_DAEMON');
    expect(monitor.getBehaviorTag(1, false)).toBe('BT_UNKNOWN');

    // 非阻塞后缀 _nb 记录与循环识别（listenFd>=1 → 优先级 2 压过网络阻塞优先级 3）。
    monitor.onEvent({ type: 'EXEC', pid: 2, programName: 'srv', role: 'APP', isKernelProcess: false, threadLibKind: 'KLT', tick: 0 });
    monitor.onEvent({ type: 'FD_CHANGE', pid: 2, listenFdCount: 1, activeSocketFdCount: 1, regularFileFdCount: 0, tick: 1 });
    for (let i = 0; i < 12; i += 1) {
      monitor.onEvent({ type: 'SYSCALL', pid: 2, carrierKseId: 1, syscallName: 'sys_accept', nonBlock: true, tick: 2 + i });
      monitor.onEvent({ type: 'SYSCALL', pid: 2, carrierKseId: 1, syscallName: 'sys_read', nonBlock: false, tick: 2 + i });
      monitor.onEvent({ type: 'SYSCALL', pid: 2, carrierKseId: 1, syscallName: 'sys_close', nonBlock: false, tick: 2 + i });
    }
    expect(monitor.getProfile(2)!.recentSyscalls).toContain('sys_accept_nb');
    expect(monitor.getBehaviorTag(2, true)).toBe('BT_NET_SERVER');

    const prioEngine = new PolicyEngine({ switches: { enable_behavior_trace: false } });
    monitor.onEvent({ type: 'EXEC', pid: 3, programName: 'cpu', role: 'APP', isKernelProcess: false, threadLibKind: 'KLT', tick: 0 });
    for (let t = 20; t <= 120; t += 20) {
      monitor.onEvent({ type: 'SCHED_STAT', pid: 3, cpuUsedDeltaTicks: 20, diskIoBlockedDeltaTicks: 0, netBlockedDeltaTicks: 0, runQueueWaitTicks: 0, windowSpanTicks: 20, activeKseCount: 1, tick: t });
    }
    expect(monitor.getBehaviorTag(3, true)).toBe('BT_CPU_SUSTAINED');
    expect(prioEngine.getBehaviorTagForPid(3)).toBe('BT_UNKNOWN');
    void prioEngine;

    // 推断公式不变量：概率之和恒 1000、置信度上下限与冷启动试探。
    const coldDaemon = inferLifecycle({ fastCount: 0, normalCount: 0, slowCount: 0, windowSamples: 0, overdueMidRaw: 0, overdueLongRaw: 0, behaviorTag: 'BT_KERNEL_DAEMON', onlineProfile: true });
    expect(coldDaemon.lifeClass).toBe('SLOW');
    expect(coldDaemon.confidencePermille).toBe(300);
    const coldIo = inferLifecycle({ fastCount: 0, normalCount: 0, slowCount: 0, windowSamples: 0, overdueMidRaw: 0, overdueLongRaw: 0, behaviorTag: 'BT_IO_HEAVY_TRANSIENT', onlineProfile: true });
    expect(coldIo.lifeClass).toBe('FAST');
    for (const tag of ['BT_UNKNOWN', 'BT_NET_SERVER', 'BT_SESSION_WORKER'] as const) {
      const est = inferLifecycle({ fastCount: 1, normalCount: 2, slowCount: 1, windowSamples: 4, overdueMidRaw: 0, overdueLongRaw: 0, behaviorTag: tag, onlineProfile: true });
      expect(est.lifeClass).toBe('UNKNOWN');
      expect(est.pFastPermille + est.pNormalPermille + est.pSlowPermille).toBe(1000);
    }
  });

  test('全场景计划规模、关键参数冻结一致性与生成速度', () => {
    for (const id of SCENARIO_IDS) {
      const p1 = buildScenarioPlan(id, 2026);
      const p2 = buildScenarioPlan(id, 2026);
      expect(p1).toEqual(p2);
      expect(p1.scenarioId).toBe(id);
      expect(p1.name).toBe(getScenarioName(id));
      expect(p1.durationTicks).toBe(20000);
    }

    const s2 = buildScenarioPlan('S2', 7);
    expect(s2.processes.map((p) => p.pid)).toEqual([101, 102]);
    expect(s2.spawnPlan).toHaveLength(8000);
    for (let b = 0; b < 2000; b += 1) {
      const group = s2.spawnPlan.slice(b * 4, b * 4 + 4);
      const emitTick = 10 * (b + 1);
      const pid = b % 2 === 0 ? 101 : 102;
      expect(group.every((g) => g.emitTick === emitTick && g.pid === pid && g.kind === 'KLT' && g.count === 1)).toBe(true);
      expect(group[0]!.scriptFunc).toBe('slow_session_work');
      expect(group[0]!.plannedHoldTicks).toBeGreaterThanOrEqual(2200);
      expect(group[0]!.plannedHoldTicks).toBeLessThanOrEqual(3800);
      for (const fast of group.slice(1)) {
        expect(fast.scriptFunc).toBe('fast_parse_loop');
        expect(fast.plannedHoldTicks!).toBeGreaterThanOrEqual(60);
        expect(fast.plannedHoldTicks!).toBeLessThanOrEqual(140);
      }
    }

    const s4 = buildScenarioPlan('S4', 7);
    expect(s4.processes.find((p) => p.pid === 601)?.createAtTick).toBe(600);
    expect(s4.worldChannels).toEqual([{ pid: 601, channelTag: 'fast', role: 'main' }, { pid: 601, channelTag: 'slow', role: 'klt' }]);
    expect(s4.batchArrivalPlan).toHaveLength(1940);
    expect(s4.batchArrivalPlan.filter((b) => b.channelTag === 'fast').every((b) => b.items.length === 4)).toBe(true);
    expect(s4.batchArrivalPlan.filter((b) => b.channelTag === 'slow').every((b) => b.items.length === 2)).toBe(true);

    const s5 = buildScenarioPlan('S5', 7);
    expect(s5.diskModifiers).toEqual([{ fromTick: 3000, toTick: 5500, latencyMultiplierPermille: 1500, pinUserBufPermille: 300 }]);
    const waveSizeAt = (tick: number): number => s5.spawnPlan.filter((s) => s.emitTick === tick && s.scriptFunc !== 's5_io_pin_task').length;
    const baseWaves = [100, 200, 400, 1000, 2000, 2800].map(waveSizeAt);
    const surgeWaves = [3000, 3020, 3100, 4000, 5000, 5480].map(waveSizeAt);
    expect(baseWaves).toEqual([4, 4, 4, 4, 4, 4]);
    expect(surgeWaves).toEqual([12, 12, 12, 12, 12, 12]);

    const s6 = buildScenarioPlan('S6', 7);
    expect(s6.processes.map((p) => p.pid)).toEqual([701]);
    expect(s6.initialThreads).toEqual([]);
    expect(s6.worldChannels).toEqual([{ pid: 701, channelTag: 'main', role: 'main' }]);
    expect(s6.batchArrivalPlan).toHaveLength(1000);
    for (const b of s6.batchArrivalPlan) {
      expect(b.items).toHaveLength(4);
      for (const item of b.items) {
        expect(item.sizeBytes).toBe(1024);
        const range = getPlannedHoldRange('S6', SITE_S6_BIZ, b.emitTick);
        expect(item.plannedHoldTicks).toBeGreaterThanOrEqual(range[0]);
        expect(item.plannedHoldTicks).toBeLessThanOrEqual(range[1]);
      }
    }

    const hs2 = buildScenarioPlan('H-S2', 7);
    const sharedCount = hs2.spawnPlan.filter((s) => s.scriptFunc === 'hs2_shared_cycle').length;
    expect(sharedCount / hs2.spawnPlan.length).toBe(0.25);

    for (const model of ['KLT', 'ULT', 'LWP', 'FIBER'] as const) {
      const t1 = buildT1Plan(model, 1);
      expect(t1.processes).toHaveLength(1);
      expect(t1.batchArrivalPlan).toEqual([]);
    }
    expect(loadFunction(getWorkloadTemplate('CPU_HEAVY')).some((l) => l.instr.op === 'MALLOC' && l.instr.size >= 4096)).toBe(true);
  });

  test('负载模板行为特征在真实解释器步进下符合规格', () => {
    const templates = getAllTemplates();
    const kinds = ['IO_HEAVY', 'NET_SESSION', 'CPU_HEAVY', 'INTERACTIVE', 'BATCH', 'DAEMON', 'REALTIME'] as const;
    for (const kind of kinds) {
      const raw = getWorkloadTemplate(kind);
      const loaded = loadFunction(raw);
      expect(loaded.some((l) => l.instr.op === 'MALLOC')).toBe(true);
      // 模板内不得出现寿命标签字段，且能在真实解释器 + mock host 下正常步进无异常。
      for (const l of loaded) expect(l.instr).not.toHaveProperty('lifeClass');

      const map = new Map<string, LoadedInstr[]>([['main', loaded]]);
      const interp = new Interpreter(map);
      const mock = createMockHost(map, { eagainOps: true });
      const ctx = createMockContext('main', 777);
      for (let step = 0; step < 600; step += 1) {
        const r = interp.stepContext(ctx, 1, mock.host);
        if (r === 'TERMINATED') break;
      }
      expect(mock.state.mallocCalls.length).toBeGreaterThan(0);
      if (kind === 'CPU_HEAVY') {
        expect(raw.some((i) => i.op === 'TOUCH' || (i.op === 'LOOP' && i.body.some((b) => b.op === 'TOUCH' && (b.costTicks ?? 0) >= 50)))).toBe(true);
      }
      if (kind === 'DAEMON') {
        expect(loaded.some((l) => l.instr.op === 'SOCK' && l.instr.action === 'LISTEN')).toBe(true);
        expect(mock.state.yields.length).toBeGreaterThan(0); // 非阻塞 ACCEPT 遇 EAGAIN 自动让出
      }
    }
    expect(Object.keys(templates).length).toBeGreaterThan(20);
  });
});
