/**
 * SimOS 无头对比实验主跑批器（设计 §8.3、§13.2）。
 *
 * 特性：
 *  - 矩阵配置读取 experiments/default_matrix.json（路径锚定 import.meta.url，不依赖 cwd）；
 *  - worker_threads 并行池（默认 workers = min(8, max(1, os.cpus().length - 1))）；
 *  - 每个 worker 运行前通过 esbuild 将 tools/batch_worker.ts 打包为带内容哈希的临时 .cjs（写 os.tmpdir()），
 *    避免 Windows/Node24 下 worker execArgv 加载 TS 的不稳定性，worker 内零共享可变状态；
 *  - 收齐后按 (groupId, scenarioId, seed)（variantTag 兜底）字典序排序并断言无重复键，保证逐字节可复现；
 *  - 默认不带 --seeds 时先跑 S1/S2/S5 代表短局校准：折算单局均值 ≤5s 用 30 种子（2310 局），>5s 按 §13.2 降 20 种子（1540 局）。
 *
 * CLI：
 *   npx tsx 04_成员_设备世界与可视化/tools/run_experiments.ts --seeds 3
 *   npx tsx 04_成员_设备世界与可视化/tools/run_experiments.ts --seeds 1 --ticks 20000 --workers 8 --out-dir <dir>
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { buildSync } from 'esbuild';
import type { ExperimentRow } from '../../01_组长_架构与内核/src/world/batch_types';
import { type ExperimentJobInput } from '../../01_组长_架构与内核/src/world/batch_entry';
import type { BatchWorkerMessage } from './batch_worker';
import {
  buildMatrixJobs,
  buildSummaryCsv,
  buildSummaryMarkdown,
  DEFAULT_SEED_START,
  expandSeedJobs,
  loadDefaultMatrixConfig,
  renderCapacitySvg,
  renderLifetimeSvg,
  serializeRawRunsCsv,
  sortExperimentRows,
  assertUniqueRowSortKeys,
  type MatrixConfig,
  type SummaryReportMeta,
} from './experiment_matrix';

export {
  buildMatrixJobs,
  buildSummaryCsv,
  buildSummaryMarkdown,
  serializeRawRunsCsv,
  sortExperimentRows,
  renderCapacitySvg,
  renderLifetimeSvg,
} from './experiment_matrix';

// 模块自身所在目录与默认输出目录（04/tools 上级的 04/results/），路径锚定 import.meta.url 而不依赖进程 cwd。
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_RESULTS_DIR = path.resolve(MODULE_DIR, '../results');

/** §8.3 默认并行度：min(8, max(1, os.cpus().length - 1))。 */
export function defaultWorkerCount(): number {
  // 预留 1 个逻辑核给主线程与系统调度，并封顶 8 个 worker，同时保证单核机器至少返回 1。
  return Math.min(8, Math.max(1, os.cpus().length - 1));
}

// 并行池可选参数集合。
export interface RunJobsPoolOptions {
  // 期望的最大 worker 并发数；实际数量还会与任务总数取小。
  workers?: number;
  // 下发给 worker 的默认 tick 数（仅对未显式指定 ticks 的任务生效）。
  ticks?: number;
  // 每完成一局回调一次 (已完成局数, 总局数)，供进度条打印。
  onProgress?: (completedJobs: number, totalJobs: number) => void;
  // 外部预打包好的 worker 入口路径；不传时由 ensureWorkerBundlePath 自动构建。
  workerBundlePath?: string;
}

// 并行池详细返回值：既含结果行，也含每局耗时与整批墙钟耗时供校准和报告统计。
export interface RunJobsPoolDetailedResult {
  rows: ExperimentRow[];
  durationsMs: number[];
  wallTimeMs: number;
}

/**
 * 将指定 worker 入口（默认 tools/batch_worker.ts）用 esbuild 打包为单文件 CJS，并按产物内容 SHA-256 哈希
 * 写入 os.tmpdir()（相同产物幂等复用、无时间戳）。
 *
 * 为什么按“esbuild 产物内容”而不是手写依赖路径列表算哈希：
 * 历史版本手写 depsToHash 路径曾把 03/tools 与 01/src/world 错拼成 04 下路径，导致改动内核/策略/场景后
 * 静默命中旧 Temp 缓存。esbuild 打包会把全部真实传递依赖内联进 code，对产物全文求 SHA-256 即可天然感知
 * 01–04 任意依赖源码变化。
 */
export function ensureWorkerBundlePathForEntry(entry: string): string {
  const resolvedEntry = path.resolve(entry);
  // bundle=true 把全量依赖内联成单文件（worker 独立加载无需再解析 TS import），write=false 先在内存取产物。
  // platform=node 保留 Node 内置模块外置引用；format=cjs + .cjs 后缀绕开 Node24 对 ESM/TS worker 加载限制；
  // target=node22 匹配当前运行时语法能力，logLevel=silent 保证打包日志不污染实验标准输出。
  const built = buildSync({
    entryPoints: [resolvedEntry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    logLevel: 'silent',
  });
  const code = built.outputFiles[0]?.text;
  if (!code) throw new Error(`esbuild 打包 ${resolvedEntry} 未产生输出`);

  // 基于实际打包产物与格式版本盐串计算内容哈希：任一上游依赖改动都会产出新 digest。
  const hash = crypto.createHash('sha256');
  hash.update(code);
  hash.update('\0simos-batch-worker-v2.5.5-esbuild-cjs');
  const digest = hash.digest('hex').slice(0, 16);
  const outPath = path.join(os.tmpdir(), `simos-batch-worker-${digest}.cjs`);
  // 幂等复用：同内容产物已落盘时直接返回路径，不再重复写盘；不同产物自然落到新文件名。
  if (!fs.existsSync(outPath)) {
    fs.writeFileSync(outPath, code, 'utf8');
  }
  return outPath;
}

/**
 * 将 tools/batch_worker.ts 用 esbuild 打包为 CJS 写到 os.tmpdir()（按打包产物内容哈希命名，防依赖漏刷缓存）。
 */
export function ensureWorkerBundlePath(): string {
  return ensureWorkerBundlePathForEntry(path.join(MODULE_DIR, 'batch_worker.ts'));
}

/**
 * 并行池执行（详细返回单局耗时序列供校准与报告统计），保证结束后 terminate 全部 worker 句柄。
 * 按 round-robin 交错分配任务使慢场景（S2/S5）在各 worker 间均匀摊派。
 */
export async function runJobsWithPoolDetailed(
  jobs: readonly ExperimentJobInput[],
  options: RunJobsPoolOptions = {},
): Promise<RunJobsPoolDetailedResult> {
  // 用 perf_hooks 单调时钟记录整批墙钟起点，不受系统时间校时回拨影响。
  const startedAt = performance.now();
  // 空任务直接短路返回，避免创建 0 个 worker 后 Promise 永不 settle。
  if (jobs.length === 0) {
    return { rows: [], durationsMs: [], wallTimeMs: 0 };
  }
  // 并发数夹在 [1, 任务数] 之间：既不超出任务数空开线程，也绝不出现 0 并发。
  const workerCount = Math.max(1, Math.min(options.workers ?? defaultWorkerCount(), jobs.length));
  const bundlePath = options.workerBundlePath ?? ensureWorkerBundlePath();

  // round-robin 交错分片（第 index 个任务分给第 index % workerCount 个 worker）：
  // 由于矩阵中慢场景连续排列，交错取模可把慢局均匀摊到各分片，减少“某 worker 全是慢局”的长尾拖尾。
  const chunks: ExperimentJobInput[][] = Array.from({ length: workerCount }, () => []);
  jobs.forEach((job, index) => {
    chunks[index % workerCount]!.push(job);
  });
  const activeChunks = chunks.filter((c) => c.length > 0);

  const workers: Worker[] = [];
  // 按分片下标固定存放各 worker 结果，保证后续聚合顺序只取决于分片编号而非完成先后。
  const perWorkerResults: Array<{ rows: ExperimentRow[]; durationsMs: number[] }> = new Array(activeChunks.length);
  // 主线程单事件循环内累加已完成局数，不存在多线程数据竞争。
  let completedJobs = 0;
  // settled 标志保证整个并行池 Promise 只会 resolve/reject 一次。
  let settled = false;

  try {
    await new Promise<void>((resolve, reject) => {
      let doneWorkers = 0;
      // 幂等收尾函数：重复调用直接忽略，防止 error、exit 等事件先后触发造成二次 settle。
      const finishOnce = (err?: Error): void => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      activeChunks.forEach((chunk, idx) => {
        // 为每个非空分片创建一个 worker；workerData 经结构化克隆传入，worker 间零共享可变状态。
        // 只有显式指定 options.ticks 时才附加 defaultTicks 字段，未指定时让任务自身配置生效。
        const worker = new Worker(bundlePath, {
          workerData: {
            jobs: chunk,
            ...(options.ticks !== undefined ? { defaultTicks: options.ticks } : {}),
          },
        });
        workers.push(worker);

        worker.on('message', (msg: BatchWorkerMessage) => {
          // 已结束后到达的迟到消息一律忽略，防止覆盖结果或重复触发进度回调。
          if (settled) return;
          if (msg.type === 'progress') {
            // 收到单局进度即累加全局完成数并透传给调用方回调。
            completedJobs += 1;
            options.onProgress?.(completedJobs, jobs.length);
          } else if (msg.type === 'done') {
            // 保存该分片的完整行与耗时数组；全部活跃分片都交卷后才正常 resolve。
            perWorkerResults[idx] = { rows: msg.rows, durationsMs: msg.durationsMs };
            doneWorkers += 1;
            if (doneWorkers === activeChunks.length) finishOnce();
          } else if (msg.type === 'error') {
            // worker 内部捕获并上报的业务异常立即转为 Promise reject，快速失败不继续等其余分片跑完。
            finishOnce(new Error(`worker #${idx} 报告错误：\n${msg.message}`));
          }
        });
        // worker 线程未捕获异常（未走 try/catch 的崩溃）同样立即 reject。
        worker.on('error', (err) => {
          finishOnce(new Error(`worker #${idx} 异常退出：${err.message}`));
        });
        worker.on('exit', (code) => {
          // 退出码非 0 且尚未收尾：无论是否发过消息都判失败。
          if (code !== 0 && !settled) {
            finishOnce(new Error(`worker #${idx} 退出码非 0（exit code = ${code}）`));
          } else if (!settled && doneWorkers < activeChunks.length && code === 0) {
            // 正常提前退出但未发 done 也视为失败，避免死等。
            const received = perWorkerResults[idx];
            if (!received) finishOnce(new Error(`worker #${idx} 未返回结果即退出（exit code = 0）`));
          }
        });
      });
    });
  } finally {
    // 无论成功或抛错都强制 terminate 所有 worker；allSettled 忽略单个终止异常确保其余仍被回收，
    // 且 await 全部句柄关闭后再继续，避免残留 worker 线程拖住 Node 进程导致命令行不退。
    await Promise.allSettled(workers.map((w) => w.terminate()));
  }

  const allRows: ExperimentRow[] = [];
  const allDurations: number[] = [];
  // 按分片下标顺序拼接结果与耗时，保证 durationsMs[i] 与分片内对应行严格对齐。
  for (const item of perWorkerResults) {
    if (!item) throw new Error('并行池结果聚合失败：存在未完成的 worker 分片');
    allRows.push(...item.rows);
    allDurations.push(...item.durationsMs);
  }
  // 完整性兜底断言：聚合行数必须恰好等于下发任务数。
  if (allRows.length !== jobs.length) {
    throw new Error(`并行池返回行数 ${allRows.length} 与任务数 ${jobs.length} 不一致`);
  }
  return { rows: allRows, durationsMs: allDurations, wallTimeMs: performance.now() - startedAt };
}

/** 便捷接口：仅返回 ExperimentRow[]（顺序为 worker 聚合顺序，写 CSV 前请用 sortExperimentRows 或 serializeRawRunsCsv 自动排序）。 */
export async function runJobsWithPool(
  jobs: readonly ExperimentJobInput[],
  options: RunJobsPoolOptions = {},
): Promise<ExperimentRow[]> {
  const out = await runJobsWithPoolDetailed(jobs, options);
  return out.rows;
}

// ---------------------------------------------------------------------------
// CLI 解析与校准/执行主流程
// ---------------------------------------------------------------------------

// CLI 参数结构化结果：布尔开关默认 false，数值与列表选项未传时保持 undefined 以便区分“未传”与“显式传入”。
export interface ExperimentCliArgs {
  seeds?: number;
  seedsList?: number[];
  workers?: number;
  ticks?: number;
  outDir?: string;
  scenarios?: string[];
  groups?: string[];
  noG5: boolean;
  configPath?: string;
  help: boolean;
}

// 解析正整数参数：拒绝非整数、0 与负数（如小数 seed 或 0 个 worker 会破坏矩阵断言或并行池）。
function parsePositiveInt(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} 必须是正整数，收到 "${raw}"`);
  return n;
}

// 解析逗号分隔列表：去首尾空白并丢弃空段（兼容 "S1, S2" 或末尾多逗号写法）。
function splitList(raw: string): string[] {
  return raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
}

export function parseExperimentCliArgs(argv: readonly string[]): ExperimentCliArgs {
  const out: ExperimentCliArgs = { noG5: false, help: false };
  // 先收集 --key 到原始字符串值的映射，再统一按各参数语义做类型转换。
  const kv = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    // 两个无值布尔开关直接置 true 并跳过本 token，不消耗下一个参数。
    if (token === '--no-g5') { out.noG5 = true; continue; }
    if (token === '--help' || token === '-h') { out.help = true; continue; }
    if (token.startsWith('--')) {
      // 同时支持 --key=value（等号右侧整体作为值）与 --key value（向后多看一位并 i+1 消费）两种形式。
      const eq = token.indexOf('=');
      if (eq > 0) {
        kv.set(token.slice(0, eq), token.slice(eq + 1));
      } else {
        const next = argv[i + 1];
        // 下一个 token 不存在或以 -- 开头都视为当前参数漏写取值，立即报错而不是把下一个开关吞成取值。
        if (next === undefined || next.startsWith('--')) throw new Error(`参数 ${token} 缺少取值`);
        kv.set(token, next);
        i += 1;
      }
    } else {
      // 不接受裸位置参数，避免误敲参数被静默忽略后跑出非预期规模实验。
      throw new Error(`无法识别的位置参数 "${token}"（请使用 --key value 形式）`);
    }
  }
  if (kv.has('--seeds')) out.seeds = parsePositiveInt(kv.get('--seeds')!, '--seeds');
  if (kv.has('--seeds-list')) {
    const list = splitList(kv.get('--seeds-list')!).map((s) => parsePositiveInt(s, '--seeds-list'));
    if (!list.length) throw new Error('--seeds-list 不能为空');
    out.seedsList = list;
  }
  if (kv.has('--workers')) out.workers = parsePositiveInt(kv.get('--workers')!, '--workers');
  if (kv.has('--ticks')) out.ticks = parsePositiveInt(kv.get('--ticks')!, '--ticks');
  if (kv.has('--out-dir')) out.outDir = kv.get('--out-dir')!;
  if (kv.has('--scenarios')) out.scenarios = splitList(kv.get('--scenarios')!);
  if (kv.has('--groups')) out.groups = splitList(kv.get('--groups')!);
  if (kv.has('--config')) out.configPath = kv.get('--config')!;
  return out;
}

export const EXPERIMENT_HELP_TEXT = `SimOS 实验跑批器（v2.5.5）
用法：npx tsx 04_成员_设备世界与可视化/tools/run_experiments.ts [选项]
  （默认）：先跑 S1/S2/S5 校准折算 20000 tick 单局均值，≤5s 跑 30 种子(2310 局)，>5s 按 §13.2 跑 20 种子(1540 局)
  --seeds N             跑前 N 个正式种子 2026001..2026000+N（如 --seeds 3 为 231 局冒烟，--seeds 1 为 77 局）
  --seeds-list 1,2      显式指定种子数值列表
  --workers W           worker_threads 并发数（默认 min(8, max(1, CPU核数-1))）
  --ticks T             单局 tick 数（默认 20000）
  --out-dir DIR         输出目录（默认 04_成员_设备世界与可视化/results，自动写 figures/*.svg）
  --scenarios S1,S2     只跑指定 scenarioId 子集（分片调试用）
  --groups G4,G1_FF     只跑指定 groupId（或 __ 前缀基组）子集
  --no-g5               排除 G5_ORACLE 参考组
  --config PATH         自定义矩阵 JSON 路径（默认 01/experiments/default_matrix.json）
`;

interface CalibSummary {
  seedCount: number;
  downgradedTo20: boolean;
  note: string;
  meanEstimatedMs: number;
}

// 正式跑批前的规模校准：用配置 calibration 指定的代表短局实测耗时线性折算到完整单局时长，决定用 30 还是 20 种子。
async function runCalibration(
  config: MatrixConfig,
  workers: number,
): Promise<CalibSummary> {
  // cal 默认取 S1/S2/S5 三个代表场景、G4_OURS 组、5000 tick 短局与 5s（thresholdMs）均值阈值。
  const cal = config.calibration;
  const calibTicks = cal.ticks;
  const fullTicks = config.defaultTicks;
  // 以首个正式种子 seedStart 构造代表短局（K=3、空 variantTag），每个代表场景各跑 1 局。
  const jobs: ExperimentJobInput[] = cal.scenarios.map((sc) => ({
    groupId: cal.groupId,
    scenarioId: sc,
    seed: config.seedStart,
    ticks: calibTicks,
    kConfig: 3,
    variantTag: '',
  }));
  // 校准日志全部写 stderr，保持 stdout 只输出实验计划、完成摘要与产物路径等结构化可读信息。
  process.stderr.write(`[校准] 运行 ${jobs.length} 个代表场景短局（${cal.groupId}，各 ${calibTicks} tick）以按 §13.2 决策种子数...\n`);
  const res = await runJobsWithPoolDetailed(jobs, { workers: Math.min(workers, jobs.length), ticks: calibTicks });
  // 按 tick 数线性比例折算：5000 tick 折算到 20000 tick 的放大倍数为 4。
  const scale = fullTicks / calibTicks;
  const details: string[] = [];
  const estimates: number[] = [];
  for (let i = 0; i < res.rows.length; i += 1) {
    // res.durationsMs 与 res.rows 在并行池内同序追加，按下标一一对应。
    const row = res.rows[i]!;
    const measuredMs = res.durationsMs[i]!;
    const estMs = measuredMs * scale;
    estimates.push(estMs);
    details.push(`${row.scenarioId} 实测 ${calibTicks}t=${measuredMs.toFixed(0)}ms → 折算 ${fullTicks}t 约 ${(estMs / 1000).toFixed(2)}s`);
  }
  // 折算单局均值 ≤ thresholdMs（5s）采用默认 30 种子（2310 局），否则按 §13.2 预案降为 20 种子（1540 局）。
  const meanEstimatedMs = estimates.reduce((a, b) => a + b, 0) / Math.max(1, estimates.length);
  const use30 = meanEstimatedMs <= cal.thresholdMs;
  const seedCount = use30 ? config.defaultSeedCount : config.fallbackSeedCount;
  const note = `${details.join('；')}；折算单局均值 ${(meanEstimatedMs / 1000).toFixed(3)}s（阈值 ${(cal.thresholdMs / 1000).toFixed(1)}s）→ 选择 ${seedCount} 种子`;
  process.stderr.write(`[校准] ${note}\n`);
  return { seedCount, downgradedTo20: !use30, note, meanEstimatedMs };
}

// 把一次实验的全部产物（2 份 CSV、1 份 Markdown 报告、2 张 SVG 图，共 5 个文件）落盘并返回路径列表。
export function writeExperimentOutputs(
  outDir: string,
  rows: readonly ExperimentRow[],
  meta: SummaryReportMeta,
): string[] {
  // recursive: true 保证目录已存在时不抛错，多级父目录不存在时自动补齐。
  fs.mkdirSync(outDir, { recursive: true });
  const figuresDir = path.join(outDir, 'figures');
  fs.mkdirSync(figuresDir, { recursive: true });

  // 写盘前统一排序并断言排序键唯一，保证 CSV/MD/SVG 三者在同一规范顺序上生成。
  const sorted = sortExperimentRows(rows);
  assertUniqueRowSortKeys(sorted);

  const rawPath = path.join(outDir, 'raw_runs.csv');
  const summaryCsvPath = path.join(outDir, 'summary.csv');
  const summaryMdPath = path.join(outDir, 'summary.md');
  const capSvgPath = path.join(figuresDir, 'capacity_lines.svg');
  const lifeSvgPath = path.join(figuresDir, 'lifetime_lines.svg');

  fs.writeFileSync(rawPath, serializeRawRunsCsv(sorted), 'utf8');
  fs.writeFileSync(summaryCsvPath, buildSummaryCsv(sorted), 'utf8');
  fs.writeFileSync(summaryMdPath, buildSummaryMarkdown(sorted, meta), 'utf8');
  fs.writeFileSync(capSvgPath, renderCapacitySvg(sorted), 'utf8');
  fs.writeFileSync(lifeSvgPath, renderLifetimeSvg(sorted), 'utf8');

  return [rawPath, summaryCsvPath, summaryMdPath, capSvgPath, lifeSvgPath];
}

export async function runExperimentCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const args = parseExperimentCliArgs(argv);
  // --help 只打印用法文本即正常返回，绝不进入校准或仿真跑批。
  if (args.help) {
    console.log(EXPERIMENT_HELP_TEXT);
    return;
  }

  // 支持 --config 指定自定义矩阵 JSON（相对路径按当前 cwd 解析成绝对路径），否则读默认矩阵配置。
  const config = args.configPath
    ? loadDefaultMatrixConfig(path.resolve(args.configPath))
    : loadDefaultMatrixConfig();
  const defaultTicks = config.defaultTicks;
  const targetTicks = args.ticks ?? defaultTicks;
  const workers = args.workers ?? defaultWorkerCount();
  // 若配置里 seedStart 为 0/空则回退到默认起始种子 2026001。
  const seedStart = config.seedStart || DEFAULT_SEED_START;

  let expanded: ExperimentJobInput[];
  let seedCount: number;
  let plannedJobCount: number;
  let seedRangeLabel: string;
  let downgradedTo20 = false;
  let calibrationNote = '';

  // 三种种子指定方式互斥分支：显式种子列表 > 前 N 个正式种子 > 默认先校准再决定 30/20 种子。
  if (args.seedsList && args.seedsList.length > 0) {
    // --seeds-list 允许不连续种子：逐个种子展开 77 组合并扁平拼接，同时断言展开总数与种子数×每种子组合数一致。
    expanded = args.seedsList.flatMap((s) => expandSeedJobs(s, config));
    seedCount = args.seedsList.length;
    plannedJobCount = seedCount * config.jobsPerSeed;
    if (expanded.length !== plannedJobCount) {
      throw new Error(`--seeds-list 展开局数断言失败：期望 ${plannedJobCount}，实际 ${expanded.length}`);
    }
    seedRangeLabel = args.seedsList.join(', ');
  } else if (args.seeds !== undefined) {
    // --seeds N 从 seedStart 连续取 N 个种子（用于 1 局种子 77 局或 3 种子 231 局等冒烟测试）。
    seedCount = args.seeds;
    expanded = buildMatrixJobs(seedCount, config);
    plannedJobCount = seedCount * config.jobsPerSeed;
    seedRangeLabel = `${seedStart} .. ${seedStart + seedCount - 1}`;
  } else {
    // 不传 --seeds 的默认正式模式：先跑代表短局校准决定 30 或 20 种子，再展开完整正式矩阵并强校验 2310/1540 规模。
    const calib = await runCalibration(config, workers);
    seedCount = calib.seedCount;
    downgradedTo20 = calib.downgradedTo20;
    calibrationNote = calib.note;
    expanded = buildMatrixJobs(seedCount, config);
    plannedJobCount = seedCount * config.jobsPerSeed;
    if (expanded.length !== plannedJobCount || (seedCount === 30 && plannedJobCount !== 2310) || (seedCount === 20 && plannedJobCount !== 1540)) {
      throw new Error(`正式矩阵展开长度 ${expanded.length} 与计划 ${plannedJobCount} 不一致`);
    }
    seedRangeLabel = `${seedStart} .. ${seedStart + seedCount - 1}`;
  }

  // 应用可选筛选（筛选只减少本次执行量，绝不改变“完整计划规模”的记录）。
  const filters: string[] = [];
  let toRun = expanded;
  if (args.scenarios && args.scenarios.length > 0) {
    // 按 scenarioId 白名单过滤场景子集。
    const allowed = new Set(args.scenarios);
    toRun = toRun.filter((j) => allowed.has(j.scenarioId));
    filters.push(`--scenarios ${args.scenarios.join(',')}`);
  }
  if (args.groups && args.groups.length > 0) {
    // groupId 匹配支持完整名或 "__" 前的基组名：传 G4_OURS 可同时命中 G4_OURS__RR 等带后缀变体组。
    const allowed = new Set(args.groups);
    toRun = toRun.filter((j) => allowed.has(j.groupId) || allowed.has(j.groupId.split('__')[0] ?? ''));
    filters.push(`--groups ${args.groups.join(',')}`);
  }
  if (args.noG5) {
    // 排除 G5 先知参考组，用于只比较纯非先知策略时的子集实验。
    toRun = toRun.filter((j) => !j.groupId.startsWith('G5_ORACLE'));
    filters.push('--no-g5');
  }
  if (args.ticks !== undefined) {
    // 显式 --ticks 覆盖每局 ticks（即使数值恰等于默认 ticks，也会记入 filters 使本次按非全量口径声明）。
    toRun = toRun.map((j) => ({ ...j, ticks: targetTicks }));
    filters.push(`--ticks ${targetTicks}`);
  }

  // 只有“无任何筛选参数 + tick 为默认 + 恰好 30×77=2310 或 20×77=1540”才认定为正式全量规模。
  const fullUnfilteredTicks = targetTicks === defaultTicks;
  const isFullScale = filters.length === 0 && fullUnfilteredTicks
    && ((seedCount === 30 && plannedJobCount === 2310) || (seedCount === 20 && plannedJobCount === 1540));

  // 生成报告头部口径标签：全量模式标注是否因 §13.2 降种子；非全量模式明确写出“非全量 2310 局正式结果”防误引用。
  let modeLabel: string;
  if (isFullScale) {
    modeLabel = `${seedCount} 种子 / ${plannedJobCount} 局（${seedCount === 20 ? '按 §13.2 自动降种子口径' : '正式全量口径'}，seed = ${seedRangeLabel}）`;
  } else {
    const shortPlanDesc = (seedCount === 30 && plannedJobCount === 2310) || (seedCount === 20 && plannedJobCount === 1540)
      ? `${seedCount} 种子完整矩阵对应 ${plannedJobCount} 局`
      : `自定义 ${seedCount} 种子对应计划 ${plannedJobCount} 局`;
    modeLabel = `自定义冒烟模式：${shortPlanDesc}（种子 ${seedRangeLabel}），本次实际执行 ${toRun.length} 局（ticks=${targetTicks}，非全量 2310 局正式结果）`;
  }

  console.log(`[实验计划] 模式：${modeLabel}`);
  console.log(`[实验计划] 完整展开计划 ${plannedJobCount} 局（${seedCount} 种子 × ${config.jobsPerSeed} 组合），本次实际执行 ${toRun.length} 局，workers=${workers}，ticks=${targetTicks}。`);
  // 筛选条件过严导致 0 局可跑时立即报错，避免产出一份空数据报告。
  if (toRun.length === 0) {
    throw new Error('筛选后没有任何可执行实验任务，请检查 --scenarios / --groups 参数');
  }

  // 节流进度日志：每跨过至少 10 个百分点或最后一局完成时写一次 stderr，避免上千局频繁刷新终端。
  let lastPct = -1;
  const res = await runJobsWithPoolDetailed(toRun, {
    workers,
    ...(args.ticks !== undefined ? { ticks: targetTicks } : {}),
    onProgress: (done, total) => {
      const pct = Math.floor((done * 100) / total);
      if (pct >= lastPct + 10 || done === total) {
        lastPct = pct;
        process.stderr.write(`[进度] ${done}/${total} 局完成（${pct}%）\n`);
      }
    },
  });

  // 收齐结果后排序并做四元组集合双向核对（用 NUL 字符 \u0000 分隔字段，正常标识符中不会出现该字符故无拼接歧义）。
  const rows = sortExperimentRows(res.rows);
  assertUniqueRowSortKeys(rows);
  const expectedKeySet = new Set(toRun.map((j) => `${j.groupId}\u0000${j.scenarioId}\u0000${j.seed}\u0000${j.variantTag ?? ''}`));
  for (const r of rows) {
    const key = `${r.groupId}\u0000${r.scenarioId}\u0000${r.seed}\u0000${r.variantTag}`;
    // 命中集合后立即删除：若同一四元组重复出现第二次，会因不在集合中而被判为“计划外”而抛错。
    if (!expectedKeySet.has(key)) throw new Error(`并行结果出现计划外排序键：${key}`);
    expectedKeySet.delete(key);
  }
  // 循环结束后集合必须恰好清空（无漏跑任务），且行数与计划执行数相等，从数学上保证计划与结果一一对应。
  if (expectedKeySet.size !== 0 || rows.length !== toRun.length) {
    throw new Error(`并行结果未与计划任务一一对应：缺失 ${expectedKeySet.size} 项`);
  }

  // totalCpuMs 为各 worker 单局耗时累加（多核并行下可远大于墙钟 wallTimeMs），meanJobMs 为单局平均耗时。
  const totalCpuMs = res.durationsMs.reduce((a, b) => a + b, 0);
  const meta: SummaryReportMeta = {
    modeLabel,
    isFullScale,
    seedCount,
    seedStart: args.seedsList?.[0] ?? seedStart,
    plannedJobCount,
    executedJobCount: rows.length,
    wallTimeMs: res.wallTimeMs,
    totalCpuMs,
    meanJobMs: totalCpuMs / Math.max(1, rows.length),
    workers,
    downgradedTo20,
    calibrationNote,
    ticks: targetTicks,
    filtersDescription: filters.join('；'),
  };

  // 输出目录默认 01/results，支持 --out-dir 指定其他目录（相对路径按 cwd 解析为绝对路径）。
  const outDir = args.outDir ? path.resolve(args.outDir) : DEFAULT_RESULTS_DIR;
  const written = writeExperimentOutputs(outDir, rows, meta);
  console.log(`[实验完成] 实际执行 ${rows.length} 局，墙钟耗时 ${(res.wallTimeMs / 1000).toFixed(2)}s，单局平均 CPU ${(meta.meanJobMs / 1000).toFixed(3)}s。`);
  for (const p of written) console.log(`  输出：${p}`);
}

// 判断本模块是否作为 CLI 主入口直接运行（对比解析后的真实文件路径）；被测试 import 时不自动执行跑批。
const isDirectCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectCli) {
  runExperimentCli(process.argv.slice(2)).catch((err: unknown) => {
    // 统一把未处理拒绝打印到 stderr 并置退出码 1，交由进程自然退出（worker 已在并行池 finally 中清理）。
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exitCode = 1;
  });
}
