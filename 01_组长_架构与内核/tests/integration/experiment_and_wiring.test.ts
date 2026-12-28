/**
 * 无头跑批 / 并行可复现 / 自检一致性 / §12.1 D 组契约接线集成测试。
 * 所有临时产物写入 os.tmpdir() 下的独立临时目录并在测试后清理，不往 01/results 塞测试垃圾。
 */
import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Kernel } from '../../src/core/kernel';
import type { KernelAllocRequest, KernelOptions, MonitorEvent, SlabPageInfo } from '../../src/core/types';
import { runBatch, runExperimentJob, type ExperimentJobInput } from '../../src/world/batch_entry';
import { buildScenarioPlan } from '../../../04_成员_设备世界与可视化/src/world/scenarios';
import { SITE_S2_FAST, SITE_S2_SLOW, SITE_S6_BIZ } from '../../../04_成员_设备世界与可视化/src/world/templates';
import {
  computeSelfcheckLines,
  formatSelfcheckLine,
  SELFcheck_CHUNK,
  SELFcheck_SEEDS,
  SELFcheck_TICKS,
} from '../../src/world/selfcheck';
import { decideOracleAllocation } from '../../../03_成员_内存管理与寿命策略/tools/oracle_policy';
import { createG5AllocationOverride, inferOracleLifeClass } from '../../../03_成员_内存管理与寿命策略/tools/g5_bridge';
import { pickBestFitPage, pickG6Page, isPageCompatibleForRequest } from '../../../03_成员_内存管理与寿命策略/src/core/memory/slab';
import {
  buildMatrixJobs,
  buildSummaryCsv,
  buildSummaryMarkdown,
  renderCapacitySvg,
  renderLifetimeSvg,
  serializeRawRunsCsv,
  sortExperimentRows,
  type SummaryReportMeta,
} from '../../../04_成员_设备世界与可视化/tools/experiment_matrix';
import { runJobsWithPool, runExperimentCli } from '../../../04_成员_设备世界与可视化/tools/run_experiments';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DIR_01 = path.resolve(TEST_DIR, '../..');
const REPO_ROOT = path.resolve(DIR_01, '..');
const TSX_LOADER = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');

function oracleSerialOverrideFor(job: ExperimentJobInput): Parameters<typeof runExperimentJob>[1] {
  if (!job.groupId.startsWith('G5_ORACLE')) return undefined;
  const k = job.kConfig === 2 || job.kConfig === 5 ? job.kConfig : 3;
  const scene = job.scenarioId === 'T1' || job.scenarioId === 'T2' || job.scenarioId === 'T3' ? 'S2' : job.scenarioId;
  return createG5AllocationOverride(scene, k);
}

function makeBaseKernel(scenarioId: 'S4' | 'S6' | 'S2', groupId: string, seed: number, override?: KernelAllocOverride): Kernel {
  const kernel = new Kernel({
    rootSeed: seed,
    cpuCount: 8,
    kConfig: 3,
    policyGroup: groupId,
    schedulerAlgorithm: 'RR',
    backgroundDaemons: true,
    ...(override ? { decideAllocationOverride: override } : {}),
  });
  kernel.loadScenario(scenarioId, seed);
  return kernel;
}

type KernelAllocOverride = NonNullable<KernelOptions['decideAllocationOverride']>;

describe('实验矩阵展开与 worker 并行可复现', () => {
  test('矩阵精确展开：30→2310、20→1540、3→231、每种子 77 组合且三元组全局唯一', () => {
    const j30 = buildMatrixJobs(30);
    const j20 = buildMatrixJobs(20);
    const j3 = buildMatrixJobs(3);
    const j1 = buildMatrixJobs(1);

    expect(j30).toHaveLength(2310);
    expect(j20).toHaveLength(1540);
    expect(j3).toHaveLength(231);
    expect(j1).toHaveLength(77);

    for (const list of [j30, j20, j3, j1]) {
      const keys = new Set(list.map((j) => `${j.groupId}\u0000${j.scenarioId}\u0000${j.seed}`));
      expect(keys.size).toBe(list.length);
    }
    expect(new Set(j3.map((j) => j.seed))).toEqual(new Set([2026001, 2026002, 2026003]));

    // 核对 77 组合的各子矩阵配额（30+10+20+6+3+4+2+2=77）
    const mainCount = j1.filter((j) => j.scenarioId.startsWith('S') && ['G1_FF', 'G2_BF', 'G3_FQ', 'G6_SITE_ONLY', 'G4_OURS'].includes(j.groupId)).length;
    const holdoutCount = j1.filter((j) => j.scenarioId === 'H-S1' || j.scenarioId === 'H-S2').length;
    const ablationCount = j1.filter((j) => j.groupId.startsWith('A')).length;
    const kCount = j1.filter((j) => j.groupId === 'G4_K2' || j.groupId === 'G4_K5').length;
    const g5Count = j1.filter((j) => j.groupId === 'G5_ORACLE').length;
    const t1Count = j1.filter((j) => j.scenarioId === 'T1').length;
    const t2Count = j1.filter((j) => j.scenarioId === 'T2').length;
    const t3Count = j1.filter((j) => j.scenarioId === 'T3').length;
    expect([mainCount, holdoutCount, ablationCount, kCount, g5Count, t1Count, t2Count, t3Count])
      .toEqual([30, 10, 20, 6, 3, 4, 2, 2]);
  });

  test('worker_threads 并行池与串行结果深度相等、乱序/不同 worker 数生成 CSV 逐字节一致', async () => {
    const oneSeed = buildMatrixJobs(1);
    const pick = (pred: (j: ExperimentJobInput) => boolean): ExperimentJobInput => {
      const found = oneSeed.find(pred);
      if (!found) throw new Error('未找到预期矩阵子任务');
      return { ...found, ticks: 1500 };
    };
    const jobs: ExperimentJobInput[] = [
      pick((j) => j.groupId === 'G4_OURS' && j.scenarioId === 'S1'),
      pick((j) => j.groupId === 'G1_FF' && j.scenarioId === 'S2'),
      pick((j) => j.groupId === 'G5_ORACLE' && j.scenarioId === 'S2'),
      pick((j) => j.groupId === 'G4_K2' && j.scenarioId === 'S1'),
      pick((j) => j.scenarioId === 'T1' && j.variantTag === 'ULT'),
      pick((j) => j.scenarioId === 'T3' && j.variantTag === 'N=4'),
    ];

    const serial = sortExperimentRows(jobs.map((j) => runExperimentJob(j, oracleSerialOverrideFor(j))));
    const poolReversed = await runJobsWithPool([...jobs].reverse(), { workers: 3 });
    const poolTwoWorkers = await runJobsWithPool(jobs, { workers: 2 });

    expect(sortExperimentRows(poolReversed)).toEqual(serial);
    expect(sortExperimentRows(poolTwoWorkers)).toEqual(serial);

    const csvSerial = serializeRawRunsCsv(serial);
    const csvPoolA = serializeRawRunsCsv(poolReversed);
    const csvPoolB = serializeRawRunsCsv(sortExperimentRows(poolTwoWorkers));
    expect(csvPoolA).toBe(csvSerial);
    expect(csvPoolB).toBe(csvSerial);
    expect(csvPoolA.charCodeAt(0)).toBe(0xfeff);
    expect(csvPoolA.startsWith('\uFEFFgroupId,scenarioId,seed,variantTag,kConfig,schedulerAlgorithm,run_fingerprint,durationTicks')).toBe(true);
    const lines = csvPoolA.trimEnd().split('\n');
    expect(lines).toHaveLength(jobs.length + 1);
    for (const line of lines) expect(line.split(',')).toHaveLength(48);

    // 指标非全 0 空洞：业务吞吐、准入率、上下文切换均有真实数值
    for (const r of serial) {
      expect(r.durationTicks).toBe(1500);
      expect(r.run_fingerprint).toMatch(/^[0-9a-f]{16}$/);
      expect(r.admissionRatePermille).toBeGreaterThan(0);
      if (r.scenarioId === 'S1' || r.scenarioId === 'S2') {
        expect(r.blocksFreedCount).toBeGreaterThan(0);
        expect(r.contextSwitchCount).toBeGreaterThan(0);
      }
    }

    const summaryCsv = buildSummaryCsv(serial);
    expect(summaryCsv).toContain('meanStrandedBytes_mean,meanStrandedBytes_std');
    expect(summaryCsv).toContain('phaseFlipLagMeanTicks_mean');

    const capSvg = renderCapacitySvg(serial);
    const lifeSvg = renderLifetimeSvg(serial);
    expect(capSvg).toContain('<svg');
    expect(capSvg).toContain('</svg>');
    expect(lifeSvg).toContain('<svg');
    expect(lifeSvg).toContain('</svg>');
    expect(renderCapacitySvg(serial)).toBe(capSvg);

    const meta: SummaryReportMeta = {
      modeLabel: '测试自定义冒烟',
      isFullScale: false,
      seedCount: 1,
      seedStart: 2026001,
      plannedJobCount: 77,
      executedJobCount: serial.length,
      wallTimeMs: 1000,
      totalCpuMs: 2000,
      meanJobMs: 333,
      workers: 3,
      downgradedTo20: false,
      calibrationNote: '',
      ticks: 1500,
      filtersDescription: '测试子集',
    };
    const md = buildSummaryMarkdown(serial, meta);
    expect(md).toContain('非全量实验声明');
    expect(md).toContain('绝不是理论上界');
    expect(md).toContain('H1（寿命聚簇减碎片');
  }, 120000);

  test('runExperimentCli 小规模真实运行写出全部文件（临时目录，不写 01/results）', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'simos-exp-cli-test-'));
    try {
      await runExperimentCli([
        '--seeds', '1',
        '--ticks', '400',
        '--scenarios', 'S1,T1,T2,T3',
        '--workers', '2',
        '--out-dir', tmpDir,
      ]);
      const raw = fs.readFileSync(path.join(tmpDir, 'raw_runs.csv'), 'utf8');
      const summary = fs.readFileSync(path.join(tmpDir, 'summary.csv'), 'utf8');
      const md = fs.readFileSync(path.join(tmpDir, 'summary.md'), 'utf8');
      const cap = fs.readFileSync(path.join(tmpDir, 'figures', 'capacity_lines.svg'), 'utf8');
      const life = fs.readFileSync(path.join(tmpDir, 'figures', 'lifetime_lines.svg'), 'utf8');

      expect(raw.charCodeAt(0)).toBe(0xfeff);
      expect(raw.trimEnd().split('\n')).toHaveLength(1 + 15); // S1 主对比 5 + K2/K5 S1 2 + T 8 = 15 局
      expect(summary.length).toBeGreaterThan(100);
      expect(md).toContain('自定义冒烟模式');
      expect(md).toContain('非全量实验声明');
      expect(cap).toContain('<svg');
      expect(life).toContain('<svg');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 120000);
});

describe('跨机一致性自检', () => {
  test('formatSelfcheckLine 格式严格固定', () => {
    expect(formatSelfcheckLine(99, '0123456789abcdef')).toBe('seed=99 fingerprint=0123456789abcdef');
  });

  test('computeSelfcheckLines 两次调用及独立 tsx CLI（cwd 在临时目录）输出 3 行完全一致', async () => {
    let progressCalls = 0;
    let lastCompleted = -1;
    const lines1 = await computeSelfcheckLines((done, total) => {
      expect(total).toBe(SELFcheck_TICKS * SELFcheck_SEEDS.length);
      expect(done).toBeGreaterThan(lastCompleted);
      lastCompleted = done;
      progressCalls += 1;
    });
    expect(progressCalls).toBe(1 + 3 * (SELFcheck_TICKS / SELFcheck_CHUNK));
    expect(lastCompleted).toBe(SELFcheck_TICKS * 3);
    expect(lines1).toHaveLength(3);

    const lines2 = await computeSelfcheckLines();
    expect(lines2).toEqual(lines1);
    for (let i = 0; i < 3; i += 1) {
      expect(lines1[i]).toMatch(new RegExp(`^seed=${SELFcheck_SEEDS[i]} fingerprint=[0-9a-f]{16}$`));
    }
    const fps = lines1.map((l) => l.split('fingerprint=')[1]);
    expect(new Set(fps).size).toBe(3);

    const scriptPath = path.resolve(DIR_01, '..', 'scripts', 'selfcheck.ts');
    const child = spawnSync(process.execPath, ['--import', pathToFileURL(TSX_LOADER).href, scriptPath], {
      cwd: os.tmpdir(),
      encoding: 'utf8',
      timeout: 120000,
    });
    expect(child.status, `stderr=${child.stderr}`).toBe(0);
    const stdoutLines = child.stdout.trim().split(/\r?\n/);
    expect(stdoutLines).toEqual(lines1);
  }, 180000);
});

describe('§12.1 D 组契约接线与机制真实性测试', () => {
  test('test_contract_wiring（bridgeCallKey 三元组与 sysAlloc 后清零、脚本 siteCallCounts 一致、Monitor 单总线）', () => {
    // ①-a 世界桥：bridgeCallKey 非空时 queryCurrentOrdinals 返回与 plan 完全一致的三元组，step 结束后清零
    const seed = 42;
    const plan = buildScenarioPlan('S6', seed);
    const expectedByOrdinal = new Map<number, Array<{ siteCallOrdinalInTask: number; emitTick: number }>>();
    for (const b of plan.batchArrivalPlan) {
      for (const item of b.items) {
        const list = expectedByOrdinal.get(item.logicalTaskOrdinal) ?? [];
        list.push({ siteCallOrdinalInTask: item.siteCallOrdinalInTask, emitTick: b.emitTick });
        expectedByOrdinal.set(item.logicalTaskOrdinal, list);
      }
    }

    let lastQuery: ((siteId: string) => { logicalTaskOrdinal: number; siteCallOrdinalInTask: number; refTick: number } | null) | null = null;
    let worldTripleHits = 0;
    let scriptSiteMatches = 0;

    const s6Override: KernelAllocOverride = (req, zones, pressure, query) => {
      lastQuery = query;
      const ord = query(req.allocSiteId);
      expect('logicalTaskOrdinal' in req).toBe(false);
      expect('plannedHoldTicks' in req).toBe(false);
      if (ord !== null && ord.logicalTaskOrdinal < 0) {
        const candidates = expectedByOrdinal.get(ord.logicalTaskOrdinal);
        expect(candidates, `世界序号 ${ord.logicalTaskOrdinal} 应在 batchArrivalPlan 中`).toBeDefined();
        expect(candidates!.some((c) => c.siteCallOrdinalInTask === ord.siteCallOrdinalInTask && c.emitTick === ord.refTick)).toBe(true);
        worldTripleHits += 1;
      }
      const life = ord === null ? 'UNKNOWN' : inferOracleLifeClass('S6', req.allocSiteId, ord.refTick);
      return decideOracleAllocation(req, zones, pressure, life, 3);
    };

    const kWorld = new Kernel({ rootSeed: seed, cpuCount: 8, policyGroup: 'G4_OURS', decideAllocationOverride: s6Override });
    kWorld.loadScenario('S6', seed);
    kWorld.step(1200);
    expect(worldTripleHits).toBeGreaterThan(20);
    // sysAlloc 调用栈已退出、bridgeCallKey 的 finally 已清零，再查序号应返回 null
    expect(lastQuery).not.toBeNull();
    expect(lastQuery!(SITE_S6_BIZ)).toBeNull();

    // ①-b 普通脚本 MALLOC：在 override 内 query 返回的 siteCallOrdinalInTask 与当前执行 ctx.siteCallCounts 一致
    const s2Override: KernelAllocOverride = (req, zones, pressure, query) => {
      const ord = query(req.allocSiteId);
      if (req.channel === 'BUSINESS' && ord !== null) {
        const execCtx = req.creatorUtid !== null
          ? kScript.threads.getUcb(req.creatorUtid)?.execContext
          : kScript.threads.getKse(req.kseId)?.execContext;
        if (execCtx && execCtx.logicalTaskOrdinal === ord.logicalTaskOrdinal && execCtx.siteCallCounts.has(req.allocSiteId)) {
          expect(ord.siteCallOrdinalInTask).toBe(execCtx.siteCallCounts.get(req.allocSiteId));
          expect(ord.siteCallOrdinalInTask).toBeGreaterThanOrEqual(1);
          scriptSiteMatches += 1;
        }
      }
      return decideOracleAllocation(req, zones, pressure, 'UNKNOWN', 3);
    };
    const kScript = new Kernel({ rootSeed: 7, cpuCount: 8, policyGroup: 'G4_OURS', decideAllocationOverride: s2Override });
    kScript.loadScenario('S2', 7);
    kScript.step(2000);
    expect(scriptSiteMatches).toBeGreaterThan(0);

    // ② 事件单总线：每个 MonitorEvent 对象引用到达 policy.onKernelEvent 恰好 1 次
    const kBus = new Kernel({ rootSeed: 11, cpuCount: 8, policyGroup: 'G4_OURS', scenarioId: 'S3' });
    const origOnEvent = kBus.policy.onKernelEvent.bind(kBus.policy);
    const delivered: MonitorEvent[] = [];
    const counts = new WeakMap<MonitorEvent, number>();
    kBus.policy.onKernelEvent = (ev: MonitorEvent): void => {
      delivered.push(ev);
      counts.set(ev, (counts.get(ev) ?? 0) + 1);
      origOnEvent(ev);
    };
    kBus.step(1000);
    expect(delivered.length).toBeGreaterThan(0);
    let maxCount = 0;
    for (const ev of delivered) maxCount = Math.max(maxCount, counts.get(ev) ?? 0);
    expect(maxCount).toBe(1);
    expect(new Set(delivered).size).toBe(delivered.length);

    // 外部环形队列与 policy 收到的事件对象引用同源同次（抽样最近 200 条逐一核对引用与计数）
    const recent = kBus.snapshot().recentEvents;
    expect(recent.length).toBeGreaterThan(0);
    for (const ev of recent) {
      expect(counts.get(ev)).toBe(1);
    }
    const types = new Set(delivered.map((e) => e.type));
    expect(types.has('ALLOC')).toBe(true);
    expect(types.has('FREE')).toBe(true);
  }, 120000);

  test('test_s2_g1_page_actually_mixes_lifetimes', () => {
    const kG1 = new Kernel({ rootSeed: 42, cpuCount: 8, policyGroup: 'G1_FF', scenarioId: 'S2' });
    kG1.step(8000);
    const g1Mixed: SlabPageInfo[] = [];
    for (const page of kG1.memory.getSlabPages()) {
      if (page.isSharedPage) continue;
      const sites = new Set<string>();
      for (const bid of page.slotBlocks) {
        if (bid === 0) continue;
        const b = kG1.memory.getBlock(bid);
        if (b && !b.freed) sites.add(b.allocSiteId);
      }
      if (sites.has(SITE_S2_SLOW) && sites.has(SITE_S2_FAST)) g1Mixed.push(page);
    }
    expect(g1Mixed.length).toBeGreaterThan(0);
    expect(kG1.memory.getSlabPages().some((p) => p.ownerZone === 'GLOBAL')).toBe(true);

    const kG4 = new Kernel({ rootSeed: 42, cpuCount: 8, policyGroup: 'G4_OURS', scenarioId: 'S2' });
    kG4.step(8000);
    const estSlow = kG4.policy.getEstimateForContext(SITE_S2_SLOW, false, false, kG4.tick);
    const estFast = kG4.policy.getEstimateForContext(SITE_S2_FAST, false, false, kG4.tick);
    expect(estSlow.lifeClass).toBe('SLOW');
    expect(estFast.lifeClass).toBe('FAST');
    expect(estSlow.lifeClass).not.toBe(estFast.lifeClass);

    // 页级 pageLifeClass 分离：SLOW 页不混入 SITE_S2_FAST、FAST 页不混入 SITE_S2_SLOW，且两类页均存在
    let slowPages = 0;
    let fastPages = 0;
    for (const page of kG4.memory.getSlabPages()) {
      const sites = new Set<string>();
      for (const bid of page.slotBlocks) {
        if (bid === 0) continue;
        const b = kG4.memory.getBlock(bid);
        if (b && !b.freed && !b.isKernelOwned) sites.add(b.allocSiteId);
      }
      if (page.pageLifeClass === 'SLOW') {
        slowPages += 1;
        expect(sites.has(SITE_S2_FAST)).toBe(false);
      }
      if (page.pageLifeClass === 'FAST') {
        fastPages += 1;
        expect(sites.has(SITE_S2_SLOW)).toBe(false);
      }
    }
    expect(slowPages).toBeGreaterThan(0);
    expect(fastPages).toBeGreaterThan(0);
    expect(kG4.verify()).toEqual([]);
  }, 120000);

  test('test_g6_independent_policy_not_degenerated_to_bf', () => {
    // ① G6 全局混放模式不调用寿命推断决策（policy.decide 调用次数为 0）且 pageLifeClass 仅占位 UNKNOWN
    const kG6 = new Kernel({ rootSeed: 42, cpuCount: 8, policyGroup: 'G6_SITE_ONLY' });
    let decideCalls = 0;
    const origDecide = kG6.policy.decide.bind(kG6.policy);
    kG6.policy.decide = (req, zones, pressure) => {
      decideCalls += 1;
      return origDecide(req, zones, pressure);
    };
    kG6.loadScenario('S1', 42);
    kG6.step(2000);
    expect(decideCalls).toBe(0);
    expect(kG6.memory.getSlabPages().every((p) => p.pageLifeClass === 'UNKNOWN')).toBe(true);
    expect(kG6.memory.getSlabPages().some((p) => kG6.memory.owner[p.pfn] === -2)).toBe(true);

    // ② 构造同站点余槽多的页 A 与其它站点余槽少的页 B：G6 开第一键选 A，关掉与 BF 一致；A 满后跨站混填 B
    const makePage = (pfn: number, siteId: string, liveSlots: number): SlabPageInfo => ({
      pfn,
      ownerZone: 'GLOBAL',
      ownerPid: 500,
      isSharedPage: false,
      pageKind: 'USER_PRIVATE',
      slotSize: 512,
      totalSlots: 8,
      liveSlots,
      pinnedSlotCount: 0,
      slotBlocks: new Int32Array(8).fill(1, 0, liveSlots),
      clusterSiteId: siteId,
      pageLifeClass: 'UNKNOWN',
      lastTouchTick: 0,
    });
    const pageA = makePage(10, 'siteA', 4); // 剩 4 个空槽
    const pageB = makePage(20, 'siteB', 6); // 剩 2 个空槽（BF 会选 B）
    const reqA: KernelAllocRequest = {
      pid: 500, kseId: 1, creatorUtid: null, sizeBytes: 512,
      isShared: false, isKernelOwned: false, isKernelStack: false,
      channel: 'BUSINESS', allocSiteId: 'siteA', anchor: null, tick: 10,
    };

    // 对照：G2 BF 选剩余槽最少的 B
    expect(pickBestFitPage([pageA, pageB])?.pfn).toBe(20);
    // G6 开 enable_context_cluster：仍优先选同 allocSiteId 的 A，证明未退化成 BF
    const g6On = pickG6Page([pageA, pageB], reqA, true);
    expect(g6On.siteHit).toBe(true);
    expect(g6On.page?.pfn).toBe(10);
    // 关掉第一键：与 BF 完全一致
    const g6Off = pickG6Page([pageA, pageB], reqA, false);
    expect(g6Off.siteHit).toBe(false);
    expect(g6Off.page?.pfn).toBe(pickBestFitPage([pageA, pageB])?.pfn);

    // A 页填满后按内存层兼容过滤排除满页，下一同站点请求跨站点混填进 B 页
    pageA.liveSlots = pageA.totalSlots;
    const candidatesAfterFullA = [pageA, pageB].filter((p) => isPageCompatibleForRequest(p, reqA, 'USER_PRIVATE', 512));
    const g6AfterFill = pickG6Page(candidatesAfterFullA, reqA, true);
    expect(g6AfterFill.siteHit).toBe(false);
    expect(g6AfterFill.page?.pfn).toBe(20);
  });

  test('test_s4_s6_fixed_arrival_rate（G1/G3/G4/A1/G5 全量 20000 tick 首次尝试严格等于计划 emitTick）', () => {
    const seed = 42;
    const groups = ['G1_FF', 'G3_FQ', 'G4_OURS', 'A1_NO_PROFILE', 'G5_ORACLE'];

    for (const group of groups) {
      // S4 精确到达与 pid=601 KSE 生命周期
      const kS4 = makeBaseKernel('S4', group, seed, group === 'G5_ORACLE' ? createG5AllocationOverride('S4', 3) : undefined);
      const planS4 = buildScenarioPlan('S4', seed);
      const holdSetS4 = new Set(planS4.batchArrivalPlan.flatMap((b) => b.items.map((it) => it.plannedHoldTicks)));
      const timerFreeDeltas: number[] = [];
      const origEvent = kS4.policy.onKernelEvent.bind(kS4.policy);
      kS4.policy.onKernelEvent = (ev: MonitorEvent): void => {
        if (ev.type === 'FREE' && ev.reason === 'TIMER_FREE') timerFreeDeltas.push(ev.freeTick - ev.allocTick);
        origEvent(ev);
      };

      expect(kS4.threads.allKses().filter((k) => k.pid === 601)).toHaveLength(0);
      kS4.step(599);
      expect(kS4.tick).toBe(599);
      expect(kS4.threads.allKses().filter((k) => k.pid === 601)).toHaveLength(0); // 相位前 tick=599 不存在 pid 601
      kS4.step(1);
      const kses601 = kS4.threads.allKses().filter((k) => k.pid === 601);
      expect(kses601).toHaveLength(2); // 1 主 KSE + 1 KLT
      expect(kses601.every((k) => k.worldDriven)).toBe(true);
      expect(kses601.map((k) => k.model).sort()).toEqual(['KLT', 'PROCESS_MAIN']);

      kS4.step(20000 - 600);
      expect(kS4.tick).toBe(20000);
      const faS4 = kS4.getWorldFirstAttemptTicks();
      expect(faS4.length).toBeGreaterThan(0);
      for (const entry of faS4) {
        expect(entry.firstAttemptTick).toBe(entry.emitTick);
        expect((entry.emitTick - 600) % 20).toBe(0);
        expect(entry.emitTick).toBeGreaterThanOrEqual(600);
        expect(entry.emitTick).toBeLessThanOrEqual(19980);
      }
      expect(new Set(faS4.map((e) => e.emitTick)).size).toBe(970);
      const firstAttemptsS4 = kS4.getWorldAllocTrace().filter((t) => t.attemptIndex === 0);
      const expectedItemsS4 = planS4.batchArrivalPlan.reduce((sum, b) => sum + b.items.length, 0);
      expect(firstAttemptsS4).toHaveLength(expectedItemsS4);
      for (const t of firstAttemptsS4) expect(t.attemptTick).toBe(t.batchEmitTick);

      expect(timerFreeDeltas.length).toBeGreaterThan(0);
      for (const d of timerFreeDeltas) {
        // 自然释放持续期精确等于 plannedHoldTicks（若遇 DMA 钉页顺延则为 plannedHoldTicks + 20k）
        const inRange = holdSetS4.has(d) || holdSetS4.has(d - 20) || holdSetS4.has(d - 40);
        expect(inRange).toBe(true);
      }

      // S6 精确到达（含 t=0）与 pid=701 KSE 精确 1 个
      const kS6 = makeBaseKernel('S6', group, seed, group === 'G5_ORACLE' ? createG5AllocationOverride('S6', 3) : undefined);
      const kses701At0 = kS6.threads.allKses().filter((k) => k.pid === 701);
      expect(kses701At0).toHaveLength(1);
      expect(kses701At0[0]!.worldDriven).toBe(true);

      kS6.step(20000);
      expect(kS6.tick).toBe(20000);
      const faS6 = kS6.getWorldFirstAttemptTicks();
      expect(faS6).toHaveLength(1000);
      for (const entry of faS6) {
        expect(entry.emitTick % 20).toBe(0);
        expect(entry.firstAttemptTick).toBe(entry.emitTick);
      }
      const emitTicksS6 = new Set(faS6.map((e) => e.emitTick));
      expect(emitTicksS6.has(0)).toBe(true); // 含 t=0
      expect(emitTicksS6.has(19980)).toBe(true);
      const planS6 = buildScenarioPlan('S6', seed);
      const expectedItemsS6 = planS6.batchArrivalPlan.reduce((sum, b) => sum + b.items.length, 0);
      const firstAttemptsS6 = kS6.getWorldAllocTrace().filter((t) => t.attemptIndex === 0);
      expect(firstAttemptsS6).toHaveLength(expectedItemsS6);
      for (const t of firstAttemptsS6) expect(t.attemptTick).toBe(t.batchEmitTick);
    }
  }, 120000);

  test('test_s6_a1_no_flip_and_behavior_prior', () => {
    const g4 = runBatch({ seed: 42, ticks: 20000, scenarioId: 'S6', groupId: 'G4_OURS', cpuCount: 8 });
    const a1 = runBatch({ seed: 42, ticks: 20000, scenarioId: 'S6', groupId: 'A1_NO_PROFILE', cpuCount: 8 });

    expect(g4.invariantErrors).toEqual([]);
    expect(a1.invariantErrors).toEqual([]);
    expect(g4.phaseTrace).toBeDefined();
    expect(a1.phaseTrace).toBeDefined();
    expect(g4.phaseTrace!.length).toBe(20000);
    expect(g4.phaseTrace!.every((p) => p.behaviorTag === 'BT_UNKNOWN')).toBe(true);
    expect(a1.phaseTrace!.every((p) => p.behaviorTag === 'BT_UNKNOWN')).toBe(true);

    const l1 = g4.metrics.phaseFlipLag1Ticks;
    const l2 = g4.metrics.phaseFlipLag2Ticks;
    expect(l1).toBeGreaterThan(0);
    expect(l2).toBeGreaterThan(0);
    expect(g4.metrics.phaseFlipLagMeanTicks).toBe(Math.floor((l1 + l2) / 2));

    // A1 关闭在线画像：两次滞后均 -1（永不翻转）
    expect(a1.metrics.phaseFlipLag1Ticks).toBe(-1);
    expect(a1.metrics.phaseFlipLag2Ticks).toBe(-1);
    expect(a1.metrics.phaseFlipLagMeanTicks).toBe(-1);

    // 非相位场景三个滞后字段保持 -1
    const s1 = runBatch({ seed: 1, ticks: 500, scenarioId: 'S1', groupId: 'G4_OURS' });
    expect(s1.metrics.phaseFlipLag1Ticks).toBe(-1);
    expect(s1.metrics.phaseFlipLag2Ticks).toBe(-1);
    expect(s1.metrics.phaseFlipLagMeanTicks).toBe(-1);
  }, 120000);

  test('test_contract_wiring_single_event_and_oracle_param', () => {
    /*
     * 方案 §12.1 精确同名契约接线用例（① Monitor 单路无重复投递且 QUEUE_TRANSFER 不涨 windowSamples；
     * ② G5 第 4 参 queryCurrentOrdinals 闭包；③ DMA 公开 pin/complete 入口解钉归零）。
     */
    // ① 跑含 MALLOC、PUSH_Q/POP_Q 与 FREE 的真实脚本负载，spy 统计每次到达 policy.onKernelEvent 的事件引用次数
    const kBus = new Kernel({ rootSeed: 23, cpuCount: 2, policyGroup: 'G4_OURS', backgroundDaemons: false });
    kBus.createProcess('bus_q', 501);
    kBus.loadScript('q_loop', [
      {
        op: 'LOOP',
        times: 40,
        body: [
          { op: 'MALLOC', size: 128, saveAs: 'a' },
          { op: 'PUSH_Q', queueName: 'q1', varName: 'a' },
          { op: 'POP_Q', queueName: 'q1', saveAs: 'b' },
          { op: 'FREE', varName: 'b' },
        ],
      },
    ]);
    const kseBus = kBus.createKlt(501, 'q_loop');
    expect(kseBus).toBeGreaterThan(0);

    const origOnEvent = kBus.policy.onKernelEvent.bind(kBus.policy);
    const delivered: MonitorEvent[] = [];
    const counts = new WeakMap<MonitorEvent, number>();
    let queueTransferEvents = 0;
    kBus.policy.onKernelEvent = (ev: MonitorEvent): void => {
      delivered.push(ev);
      counts.set(ev, (counts.get(ev) ?? 0) + 1);
      if (ev.type === 'QUEUE_TRANSFER') {
        queueTransferEvents += 1;
        const typedEvent: MonitorEvent = ev; // QUEUE_TRANSFER 属于 MonitorEvent 联合类型，类型断言直接通过
        expect(typedEvent.type).toBe('QUEUE_TRANSFER');
        const blk = kBus.memory.getBlock(ev.blockId);
        if (blk) {
          const beforeSamples = kBus.policy.getContextDebugInfo(blk.allocSiteId, blk.isShared, kBus.tick).windowSamples;
          origOnEvent(ev);
          const afterSamples = kBus.policy.getContextDebugInfo(blk.allocSiteId, blk.isShared, kBus.tick).windowSamples;
          expect(afterSamples).toBe(beforeSamples); // QUEUE_TRANSFER 不使 windowSamples 增加
          return;
        }
      }
      origOnEvent(ev);
    };
    kBus.step(800);
    expect(delivered.length).toBeGreaterThan(0);
    expect(queueTransferEvents).toBeGreaterThan(0); // 负载确实产生了队列换标签事件
    const types = new Set(delivered.map((e) => e.type));
    expect(types.has('ALLOC')).toBe(true);
    expect(types.has('FREE')).toBe(true);
    for (const ev of delivered) expect(counts.get(ev)).toBe(1); // 每次发射恰好 1 次到达 policy
    expect(new Set(delivered).size).toBe(delivered.length);

    // ② G5 第 4 参 queryCurrentOrdinals 闭包：不持有 MemoryDeps，只凭第 4 参读取三元组且与普通脚本 siteCallCounts 一致
    let scriptOrdinalHits = 0;
    const oracleOverride: KernelAllocOverride = (req, zones, pressure, queryCurrentOrdinals) => {
      const ord = queryCurrentOrdinals(req.allocSiteId);
      expect('logicalTaskOrdinal' in req).toBe(false);
      if (ord !== null && ord.logicalTaskOrdinal >= 0) {
        const execCtx = req.creatorUtid !== null
          ? kScriptG5.threads.getUcb(req.creatorUtid)?.execContext
          : kScriptG5.threads.getKse(req.kseId)?.execContext;
        if (execCtx && execCtx.siteCallCounts.has(req.allocSiteId)) {
          expect(ord.siteCallOrdinalInTask).toBe(execCtx.siteCallCounts.get(req.allocSiteId));
          expect(ord.siteCallOrdinalInTask).toBeGreaterThanOrEqual(1);
          scriptOrdinalHits += 1;
        }
      }
      const life = ord === null ? 'UNKNOWN' : inferOracleLifeClass('S2', req.allocSiteId, ord.refTick);
      return decideOracleAllocation(req, zones, pressure, life, 3);
    };
    const kScriptG5 = new Kernel({ rootSeed: 31, cpuCount: 4, policyGroup: 'G5_ORACLE', decideAllocationOverride: oracleOverride });
    kScriptG5.loadScenario('S2', 31);
    kScriptG5.step(1500);
    expect(scriptOrdinalHits).toBeGreaterThan(0);

    // ③ DMA 公开入口：pinBufferForDma 钉住 -> KSE 退出转延迟回收 -> completeDmaIo 模拟 IRQ1 解钉 -> 块释放且延迟计数归 0
    const kDma = new Kernel({ cpuCount: 2, totalFrames: 128, policyGroup: 'G4_OURS', backgroundDaemons: false });
    const pidDma = kDma.createProcess('dma_public_proc', 660).pid;
    const kseDma = kDma.createKlt(pidDma, 'dma_noop');
    const allocDma = kDma.memory.sysAlloc({
      pid: pidDma, kseId: kseDma, creatorUtid: null, sizeBytes: 512, isShared: false,
      isKernelOwned: false, isKernelStack: false, channel: 'BUSINESS',
      allocSiteId: 'dma_public_entry_site', anchor: null, tick: kDma.tick,
    });
    expect(allocDma.ok).toBe(true);
    const dmaBlockId = allocDma.blockId;
    const dmaPfn = kDma.memory.getBlock(dmaBlockId)!.pfns[0]!;
    expect(kDma.memory.pinBufferForDma(dmaBlockId, dmaPfn)).toBe(true);
    expect(kDma.memory.getBlock(dmaBlockId)!.dmaPinCount).toBe(1);
    expect(kDma.memory.sysFree(pidDma, kseDma, null, dmaBlockId, kDma.tick)).toBe(false); // 钉住期间不可 free

    kDma.terminateKse(kseDma); // 退出延迟回收，不立即释放物理块
    const deferredBlk = kDma.memory.getBlock(dmaBlockId)!;
    expect(deferredBlk.freed).toBe(false);
    expect(deferredBlk.pendingExitReclaim).toBe(true);

    kDma.memory.completeDmaIo(dmaBlockId, dmaPfn, kDma.tick); // IRQ1 完成解钉收尾
    expect(kDma.memory.getBlock(dmaBlockId)!.freed).toBe(true);
    expect(kDma.memory.getBlock(dmaBlockId)!.dmaPinCount).toBe(0);
    expect(kDma.memory.getBlock(dmaBlockId)!.pendingExitReclaim).toBe(false);
    expect(kDma.memory.getDeferredBlockCount()).toBe(0);
    expect(kDma.verify()).toEqual([]);
  }, 120000);
});
