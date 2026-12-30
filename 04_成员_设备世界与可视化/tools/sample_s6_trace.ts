#!/usr/bin/env node
/**
 * F4 S6 相位轨迹采样与正式结果交叉校验。
 *
 * 输出列：groupId,seed,tick,lifeClass,pSlowPermille,pFastPermille
 * 只调用公开 Kernel/PolicyEngine 接口；不修改场景、策略或种子派生。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { computePhaseFlipLags } from '../../01_组长_架构与内核/src/world/batch_entry';

interface TraceJob {
  groupId: 'G4_OURS' | 'A1_NO_PROFILE';
  seed: number;
  ticks: number;
}

interface TraceResult {
  groupId: TraceJob['groupId'];
  seed: number;
  tick: Float64Array;
  pFast: Uint16Array;
  pSlow: Uint16Array;
  lifeCode: Uint8Array;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RESULTS = path.resolve(HERE, '../results');
const OUT_CSV = path.join(RESULTS, 'phase_trace_s6_g4_a1.csv');
const RAW_CSV = path.join(RESULTS, 'formal_archive/raw_runs.csv');
const WORKER = path.join(HERE, 'sample_s6_trace_worker.ts');
const TICKS = 20000;
const SEEDS = Array.from({ length: 20 }, (_, i) => 2026001 + i);

function parseFormalMeans(): { lag1: number; lag2: number; lagMean: number; a1Unflipped: number } {
  const lines = fs.readFileSync(RAW_CSV, 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  const head = lines[0]!.split(',');
  const col = (name: string): number => {
    const idx = head.indexOf(name);
    if (idx < 0) throw new Error(`raw_runs.csv 缺少列 ${name}`);
    return idx;
  };
  const iGroup = col('groupId');
  const iScenario = col('scenarioId');
  const iTag = col('variantTag');
  const iLag1 = col('phaseFlipLag1Ticks');
  const iLag2 = col('phaseFlipLag2Ticks');
  const iLagMean = col('phaseFlipLagMeanTicks');
  const g4: number[][] = [];
  let a1Unflipped = 0;
  for (const line of lines.slice(1)) {
    const cells = line.split(',');
    if (cells[iScenario] !== 'S6' || cells[iTag] !== '') continue;
    if (cells[iGroup] === 'G4_OURS') {
      g4.push([Number(cells[iLag1]), Number(cells[iLag2]), Number(cells[iLagMean])]);
    } else if (cells[iGroup] === 'A1_NO_PROFILE'
      && Number(cells[iLag1]) === -1 && Number(cells[iLag2]) === -1 && Number(cells[iLagMean]) === -1) {
      a1Unflipped += 1;
    }
  }
  if (g4.length !== 20) throw new Error(`正式 G4/S6 行数 ${g4.length} != 20`);
  const avg = (idx: number): number => g4.reduce((sum, row) => sum + row[idx]!, 0) / g4.length;
  return { lag1: avg(0), lag2: avg(1), lagMean: avg(2), a1Unflipped };
}

function lifeName(code: number): 'FAST' | 'NORMAL' | 'SLOW' | 'UNKNOWN' {
  return code === 1 ? 'FAST' : code === 2 ? 'NORMAL' : code === 3 ? 'SLOW' : 'UNKNOWN';
}

async function runWorker(job: TraceJob): Promise<TraceResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER, {
      workerData: job,
      execArgv: ['--import', 'tsx'],
    });
    let settled = false;
    worker.once('message', (msg: TraceResult) => {
      settled = true;
      resolve(msg);
      void worker.terminate();
    });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (!settled && code !== 0) reject(new Error(`worker exit ${code}: ${job.groupId}/${job.seed}`));
    });
  });
}

async function main(): Promise<void> {
  fs.mkdirSync(RESULTS, { recursive: true });
  const started = performance.now();
  const formal = parseFormalMeans();
  const jobs: TraceJob[] = [];
  for (const groupId of ['G4_OURS', 'A1_NO_PROFILE'] as const) {
    for (const seed of SEEDS) jobs.push({ groupId, seed, ticks: TICKS });
  }
  const concurrency = Math.max(1, Math.min(8, os.cpus().length - 1));
  const results: TraceResult[] = new Array(jobs.length);
  let next = 0;
  async function consume(): Promise<void> {
    while (next < jobs.length) {
      const idx = next;
      next += 1;
      results[idx] = await runWorker(jobs[idx]!);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => consume()));

  const stream = fs.createWriteStream(OUT_CSV, { encoding: 'utf8' });
  stream.write('groupId,seed,tick,lifeClass,pSlowPermille,pFastPermille\n');
  for (const result of results) {
    for (let i = 0; i < result.tick.length; i += 1) {
      stream.write(`${result.groupId},${result.seed},${result.tick[i]},${lifeName(result.lifeCode[i]!)},${result.pSlow[i]},${result.pFast[i]}\n`);
    }
  }
  await new Promise<void>((resolve, reject) => {
    stream.end(() => resolve());
    stream.once('error', reject);
  });

  const lags = results.filter((r) => r.groupId === 'G4_OURS').map((r) =>
    computePhaseFlipLags(Array.from(r.lifeCode, (code, i) => ({
      tick: r.tick[i]!, lifeClass: lifeName(code),
    })), TICKS));
  const a1 = results.filter((r) => r.groupId === 'A1_NO_PROFILE').map((r) =>
    computePhaseFlipLags(Array.from(r.lifeCode, (code, i) => ({
      tick: r.tick[i]!, lifeClass: lifeName(code),
    })), TICKS));
  const avg = (fn: (x: ReturnType<typeof computePhaseFlipLags>) => number): number =>
    lags.reduce((sum, x) => sum + fn(x), 0) / lags.length;
  const lag1 = avg((x) => x.phaseFlipLag1Ticks);
  const lag2 = avg((x) => x.phaseFlipLag2Ticks);
  const lagMean = avg((x) => x.phaseFlipLagMeanTicks);
  const a1Unflipped = a1.filter((x) => x.phaseFlipLag1Ticks === -1 && x.phaseFlipLag2Ticks === -1).length;
  const elapsed = (performance.now() - started) / 1000;
  console.log(`[F4] G4 lag1 均值 = ${lag1.toFixed(1)}（正式 ${formal.lag1.toFixed(1)}）`);
  console.log(`[F4] G4 lag2 均值 = ${lag2.toFixed(1)}（正式 ${formal.lag2.toFixed(1)}）`);
  console.log(`[F4] G4 lagMean 均值 = ${lagMean.toFixed(1)}（正式 ${formal.lagMean.toFixed(1)}）`);
  console.log(`[F4] A1 未翻转种子数 = ${a1Unflipped}/20（正式 ${formal.a1Unflipped}/20）`);
  console.log(`[F4] 采样耗时 = ${elapsed.toFixed(2)} s；轨迹 ${OUT_CSV}`);
  if (Math.abs(lag1 - formal.lag1) > 0.05 || Math.abs(lag2 - formal.lag2) > 0.05
    || Math.abs(lagMean - formal.lagMean) > 0.05 || a1Unflipped !== 20) {
    throw new Error('F4 采样与正式 raw_runs.csv 的相位翻转口径不一致');
  }
}

await main();
