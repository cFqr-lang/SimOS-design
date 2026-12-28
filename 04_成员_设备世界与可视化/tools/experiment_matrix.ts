/**
 * 实验矩阵展开、排序、CSV/Markdown/SVG 纯函数工具（设计 §8.1~§8.3）。
 * 所有路径锚定本模块所在目录（import.meta.url），绝不依赖 process.cwd()。
 * 全部输出函数均为纯函数：相同输入产生逐字节相同输出（不含时间戳或随机数）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { METRIC_KEYS, type ExperimentJobInput } from '../../01_组长_架构与内核/src/world/batch_entry';
import type { ExperimentRow } from '../../01_组长_架构与内核/src/world/batch_types';
import type { MetricsSnapshot } from '../../01_组长_架构与内核/src/core/types';

// 矩阵配置文件默认路径锚定本模块所在目录（tools/）上级的 experiments/default_matrix.json，与 cwd 无关。
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MATRIX_PATH = path.resolve(MODULE_DIR, '../experiments/default_matrix.json');
// 单种子 77 个组合来源：主对比 5组×6场景=30，留出 5×2=10（累40），消融 5×4=20（累60），
// K 敏感 2变体×3场景=6（累66），先知参考 1×3=3（累69），全形态 list 固定 8 项（4 T1+2 T2+2 T3，累77）。
export const MATRIX_JOBS_PER_SEED = 77;
// 正式实验默认起始种子：30 种子对应 2026001..2026030（20 种子取前 20 个连续整数）。
export const DEFAULT_SEED_START = 2026001;

// 矩阵变体描述：在普通 (groupId, scenarioId) 之外附加 K、标签及 T1/T2/T3 形态专项覆盖参数。
export interface MatrixVariant {
  groupId: string;
  scenarioId?: string;
  kConfig?: 2 | 3 | 5;
  variantTag?: string;
  // T3 静态映射 N（内核线程数）覆盖项，例如 N=2 / N=4。
  lwpN?: number;
  // T1 执行流承载模型覆盖项：内核级线程 KLT / 用户级线程 ULT / 轻权进程 LWP / 协程 FIBER。
  t1Model?: 'KLT' | 'ULT' | 'LWP' | 'FIBER';
  // T2 调度算法覆盖项：时间片轮转 RR 或优先级 PRIORITY。
  schedulerAlgorithm?: 'RR' | 'PRIORITY';
}

// 矩阵子表：三种 kind 决定不同的笛卡尔积/固定列表展开方式。
export interface MatrixSubTable {
  // grid=groups×scenarios 笛卡尔积；variantGrid=variants×scenarios 笛卡尔积；list=jobs 固定项列表。
  kind: 'grid' | 'variantGrid' | 'list';
  id: string;
  label: string;
  groups?: string[];
  scenarios?: string[];
  kConfig?: 2 | 3 | 5;
  variants?: MatrixVariant[];
  jobs?: MatrixVariant[];
}

// 矩阵顶层配置结构：对应 default_matrix.json 的全部字段。
export interface MatrixConfig {
  version: string;
  seedStart: number;
  // 默认正式种子数（30→2310 局）与超阈值降级种子数（20→1540 局）。
  defaultSeedCount: number;
  fallbackSeedCount: number;
  defaultTicks: number;
  jobsPerSeed: number;
  // 跑正式矩阵前的短局校准参数：代表场景、组别、短局 tick 数与单局均值阈值（毫秒）。
  calibration: {
    scenarios: string[];
    groupId: string;
    ticks: number;
    thresholdMs: number;
  };
  subMatrices: MatrixSubTable[];
}

// 读取并解析矩阵 JSON；默认参数指向 DEFAULT_MATRIX_PATH，也可由 --config 传入其他路径。
export function loadDefaultMatrixConfig(configPath = DEFAULT_MATRIX_PATH): MatrixConfig {
  const raw = fs.readFileSync(configPath, 'utf8');
  return JSON.parse(raw) as MatrixConfig;
}

/** 展开单个种子的 77 个组合（顺序严格按 default_matrix.json 子表与组/场景声明顺序）。 */
export function expandSeedJobs(seed: number, config: MatrixConfig): ExperimentJobInput[] {
  const jobs: ExperimentJobInput[] = [];
  // 外层严格按 subMatrices 在 JSON 中的声明顺序遍历，绝不对子表排序，保证同种子展开顺序固定。
  for (const sub of config.subMatrices) {
    if (sub.kind === 'grid') {
      // grid 型三层循环顺序：子表 → groupId 外层 → scenarioId 内层（组优先，同组内连续展开各场景）。
      for (const groupId of sub.groups ?? []) {
        for (const scenarioId of sub.scenarios ?? []) {
          jobs.push({
            groupId,
            scenarioId,
            seed,
            // 子表未声明 kConfig 时回退到主对比默认 K=3；grid 普通组合 variantTag 为空串。
            kConfig: sub.kConfig ?? 3,
            variantTag: '',
          });
        }
      }
    } else if (sub.kind === 'variantGrid') {
      // variantGrid 型：变体外层、场景内层；用于 K=2/K=5 敏感性变体跨 S1/S2/S5 展开。
      for (const variant of sub.variants ?? []) {
        for (const scenarioId of sub.scenarios ?? []) {
          jobs.push(variantToJob(variant, scenarioId, seed, sub.kConfig));
        }
      }
    } else {
      // list 型（全形态专项）：逐条按 jobs 固定项顺序展开，场景取变体自带 scenarioId，缺省回退子表 scenarios[0]。
      for (const variant of sub.jobs ?? []) {
        const scenarioId = variant.scenarioId ?? sub.scenarios?.[0];
        if (!scenarioId) throw new Error(`矩阵子表 ${sub.id} 的固定项缺少 scenarioId`);
        jobs.push(variantToJob(variant, scenarioId, seed, sub.kConfig));
      }
    }
  }
  // 每个种子展开完立即核对组合数必须等于 jobsPerSeed（标准配置 77），防止配置漏组多组静默流入实验。
  assertSeedCombinations(jobs.length, config.jobsPerSeed);
  return jobs;
}

// 把矩阵变体描述规范化为单局输入 ExperimentJobInput。
function variantToJob(
  v: MatrixVariant,
  scenarioId: string,
  seed: number,
  fallbackK: 2 | 3 | 5 | undefined,
): ExperimentJobInput {
  return {
    groupId: v.groupId,
    scenarioId,
    seed,
    // K 取值优先级：变体自身 kConfig > 子表传入的 fallbackK > 全局默认 3。
    kConfig: v.kConfig ?? fallbackK ?? 3,
    variantTag: v.variantTag ?? '',
    // 可选形态参数仅在变体显式声明时展开进对象，避免给普通组混入无关覆盖字段改变内核默认配置。
    ...(v.lwpN !== undefined ? { lwpN: v.lwpN } : {}),
    ...(v.t1Model !== undefined ? { t1Model: v.t1Model } : {}),
    ...(v.schedulerAlgorithm !== undefined ? { schedulerAlgorithm: v.schedulerAlgorithm } : {}),
  };
}

function assertSeedCombinations(actual: number, expected: number): void {
  if (actual !== expected) {
    throw new Error(`每种子组合数断言失败：期望 ${expected}，实际 ${actual}`);
  }
}

/**
 * 展开 seedCount 个种子（默认种子起点 2026001）的完整矩阵。
 * 断言组合数恒为 seedCount * 77（30→2310、20→1540）且 (groupId, scenarioId, seed) 三元组全局唯一。
 */
export function buildMatrixJobs(seedCount: number, matrixConfig?: MatrixConfig): ExperimentJobInput[] {
  // seedCount 必须是正整数（Number.isInteger 同时排除 NaN、Infinity 与小数）。
  if (!Number.isInteger(seedCount) || seedCount <= 0) {
    throw new RangeError(`seedCount 必须为正整数，收到 ${seedCount}`);
  }
  const config = matrixConfig ?? loadDefaultMatrixConfig();
  const expectedTotal = seedCount * config.jobsPerSeed;
  // 在标准每种子 77 组合口径下，对两个正式种子档位额外硬编码核对总局数 30→2310、20→1540。
  if (config.jobsPerSeed === MATRIX_JOBS_PER_SEED) {
    if (seedCount === 30 && expectedTotal !== 2310) throw new Error('30 种子计划局数必须精确为 2310');
    if (seedCount === 20 && expectedTotal !== 1540) throw new Error('20 种子计划局数必须精确为 1540');
  }
  const jobs: ExperimentJobInput[] = [];
  // 种子按 config.seedStart + i 连续递增：i=0..seedCount-1 共 seedCount 个种子，种子外层、单种子内组合内层。
  for (let i = 0; i < seedCount; i += 1) {
    jobs.push(...expandSeedJobs(config.seedStart + i, config));
  }
  if (jobs.length !== expectedTotal) {
    throw new Error(`矩阵展开长度断言失败：期望 ${expectedTotal}，实际 ${jobs.length}`);
  }
  // 用 NUL 字符（\u0000）拼接 (groupId, scenarioId, seed) 三元组作集合键校验全局无重复：
  // NUL 不可能出现在正常标识符里，因此拼接无歧义（同组变体使用不同 groupId 区分）。
  const triples = new Set<string>();
  for (const job of jobs) {
    const key = `${job.groupId}\u0000${job.scenarioId}\u0000${job.seed}`;
    if (triples.has(key)) {
      throw new Error(`矩阵 (groupId, scenarioId, seed) 三元组重复：${job.groupId}/${job.scenarioId}/${job.seed}`);
    }
    triples.add(key);
  }
  return jobs;
}

// ---------------------------------------------------------------------------
// 排序与 CSV 序列化（纯函数、跨机器逐字节一致）
// ---------------------------------------------------------------------------

// 字符串字典序比较：直接用码元关系运算符 < / > 比较，不用 localeCompare。
// 原因：localeCompare 依赖运行机器操作系统区域与 ICU 排序规则（大小写、连字符、下划线顺序可能不同），
// 而 < / > 按 UTF-16 码元值严格比较，保证不同电脑/不同系统区域设置下排序逐字节一致。
function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 按 (groupId, scenarioId, seed) 字典序排序，并以 variantTag 兜底保证严格稳定。 */
export function compareExperimentRows(a: ExperimentRow, b: ExperimentRow): number {
  // || 短路链：前一级比较非 0 时直接采用该结果，全相等才落到下一级；
  // seed 为数值用减法比较，末尾以 variantTag 兜底使四元组构成全序（相等四元组才返回 0）。
  return cmpStr(a.groupId, b.groupId)
    || cmpStr(a.scenarioId, b.scenarioId)
    || (a.seed - b.seed)
    || cmpStr(a.variantTag, b.variantTag);
}

// 先浅拷贝数组再 sort，绝不原地修改调用方传入的 readonly 数组，保持纯函数语义。
export function sortExperimentRows(rows: readonly ExperimentRow[]): ExperimentRow[] {
  return [...rows].sort(compareExperimentRows);
}

// 断言所有行的四元组排序键 (groupId, scenarioId, seed, variantTag) 互不重复，防止重复写行或静默覆盖。
export function assertUniqueRowSortKeys(rows: readonly ExperimentRow[]): void {
  const seen = new Set<string>();
  for (const r of rows) {
    const key = `${r.groupId}\u0000${r.scenarioId}\u0000${r.seed}\u0000${r.variantTag}`;
    if (seen.has(key)) throw new Error(`排序键重复：${r.groupId}/${r.scenarioId}/${r.seed}/${r.variantTag}`);
    seen.add(key);
  }
}

// CSV 前 7 个标识与溯源列：组、场景、种子、变体标签、K 配置、调度算法与 16 位运行指纹。
export const CSV_IDENTIFIER_COLUMNS = [
  'groupId', 'scenarioId', 'seed', 'variantTag', 'kConfig', 'schedulerAlgorithm', 'run_fingerprint',
] as const;

// raw_runs.csv 总列数固定为 7 标识列 + 41 个 METRIC_KEYS 指标列 = 48 列，顺序永不随 worker 返回顺序改变。
export const CSV_COLUMNS: readonly string[] = [...CSV_IDENTIFIER_COLUMNS, ...METRIC_KEYS];

// CSV 字段转义：含逗号、双引号、LF 或 CR 时整体用双引号包裹，并把字段内部每个双引号替换为两个双引号。
function escapeCsvField(value: string | number): string {
  const s = String(value);
  if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

// 按列名动态读取行字段；未定义字段回退为空字符串（当前所有声明列在行对象上均有值）。
function rowField(row: ExperimentRow, col: string): string | number {
  return (row as unknown as Record<string, string | number>)[col] ?? '';
}

/** 生成 raw_runs.csv 完整文本（UTF-8 带 BOM，\n 换行，列顺序固定）。 */
export function serializeRawRunsCsv(rows: readonly ExperimentRow[]): string {
  // 序列化内部再次强制排序并校验唯一键：调用方即便直接传未排序行也能得到确定性字节序列。
  const sorted = sortExperimentRows(rows);
  assertUniqueRowSortKeys(sorted);
  const lines: string[] = [CSV_COLUMNS.join(',')];
  for (const row of sorted) {
    lines.push(CSV_COLUMNS.map((col) => escapeCsvField(rowField(row, col))).join(','));
  }
  // 前缀 \uFEFF（UTF-8 BOM）让 Windows Excel 直接双击打开时正确识别 UTF-8 中文而不乱码；
  // 固定用 '\n' 换行而非随操作系统变化的 CRLF，并以 '\n' 收尾，保证跨机器逐字节可复现。
  return `\uFEFF${lines.join('\n')}\n`;
}

// summary.csv 精选的 21 项汇总指标：覆盖滞留/碎片 4 项、准入与 OOM 及饥饿 4 项、释放与任务完成 2 项、
// Slab 腾空与 S6 相位翻转滞后 4 项、内核/ULT 切换与连带停滞 3 项、栈池与尺寸取整及搬移和违约 4 项。
export const SUMMARY_METRICS: readonly (keyof MetricsSnapshot)[] = [
  'meanStrandedBytes',
  'strandedByteTicksPerFreedBlock',
  'retainedPagePermille',
  'strandedWastePermille',
  'admissionRatePermille',
  'oomRejectCount',
  'initialStarveCount',
  'blocksFreedCount',
  'completedTaskCount',
  'slabPagesRecycled',
  'phaseFlipLag1Ticks',
  'phaseFlipLag2Ticks',
  'phaseFlipLagMeanTicks',
  'contextSwitchCount',
  'ultSwitchCount',
  'carrierBlockCascadeTicks',
  'kernelStackPagesUsed',
  'stackPagesInInfrastructurePool',
  'sizeRoundingWasteBytes',
  'movedSlots',
  'deadlineMissCount',
];

export interface MeanStd {
  n: number;
  mean: number;
  std: number;
}

// 计算样本数、算术均值与样本标准差：空数组返回 n=0 且 mean/std 为 0；分母用 n-1（贝塞尔校正）。
export function meanAndStd(values: readonly number[]): MeanStd {
  const n = values.length;
  if (n === 0) return { n: 0, mean: 0, std: 0 };
  const mean = values.reduce((acc, v) => acc + v, 0) / n;
  // n<=1（仅 1 个样本）时离散程度不可估，方差直接取 0 而不除以 0 产生 NaN。
  const variance = n > 1 ? values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (n - 1) : 0;
  return { n, mean, std: Math.sqrt(variance) };
}

// 格式化为 Markdown 表格用的 "均值 ± 标准差" 文本；无样本时显示破折号占位而不伪造 0。
function fmtMeanStd(ms: MeanStd, digits = 1): string {
  if (ms.n === 0) return '—';
  return `${ms.mean.toFixed(digits)} ± ${ms.std.toFixed(digits)}`;
}

// 定点数格式化：digits=0 且本身为整数时直接 String 输出（避免 -0 显示成 "-0" 的观感问题），否则 toFixed。
function fmtFixed(n: number, digits = 2): string {
  return Number.isInteger(n) && digits === 0 ? String(n) : n.toFixed(digits);
}

// 按 [groupId, scenarioId, variantTag] 三元组聚合多行种子样本（不含 seed，使不同种子的同组合归入同一组）。
// 用 JSON.stringify 序列化三元组作 Map 键，天然免疫字段内部包含分隔符导致的拼接碰撞。
export function aggregateByGroupScenarioVariant(rows: readonly ExperimentRow[]): Map<string, ExperimentRow[]> {
  const map = new Map<string, ExperimentRow[]>();
  for (const r of rows) {
    const key = JSON.stringify([r.groupId, r.scenarioId, r.variantTag]);
    const list = map.get(key);
    if (list) list.push(r);
    else map.set(key, [r]);
  }
  return map;
}

/** 生成 summary.csv（按 groupId/scenarioId/variantTag 聚合均值与标准差，带 BOM）。 */
export function buildSummaryCsv(rows: readonly ExperimentRow[]): string {
  const groups = aggregateByGroupScenarioVariant(rows);
  // 聚合键排序同样用码元比较 cmpStr 保证跨机器行顺序确定（注意键是 JSON 数组字符串，顺序稳定即可）。
  const keys = [...groups.keys()].sort(cmpStr);
  // 表头共 4 + 21×2 = 46 列：groupId、scenarioId、variantTag、sampleCount，随后每项指标的 _mean 与 _std。
  const header = ['groupId', 'scenarioId', 'variantTag', 'sampleCount'];
  for (const m of SUMMARY_METRICS) header.push(`${m}_mean`, `${m}_std`);
  const lines = [header.join(',')];
  for (const key of keys) {
    const list = groups.get(key)!;
    // 同组内 groupId/scenarioId/variantTag 完全一致，取首行即可还原三列标识；sampleCount 记录实际样本局数。
    const first = list[0]!;
    const cols: Array<string | number> = [first.groupId, first.scenarioId, first.variantTag, list.length];
    for (const m of SUMMARY_METRICS) {
      const ms = meanAndStd(list.map((r) => r[m] as number));
      // 均值与标准差统一保留 3 位小数，兼顾精度与表格整洁。
      cols.push(fmtFixed(ms.mean, 3), fmtFixed(ms.std, 3));
    }
    lines.push(cols.map((c) => escapeCsvField(c)).join(','));
  }
  // 与 raw_runs.csv 一致：UTF-8 BOM + LF 换行 + 末尾换行。
  return `\uFEFF${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// summary.md 中文报告
// ---------------------------------------------------------------------------

// 报告元数据：记录运行口径、规模、计划与实际执行局数、墙钟/CPU 耗时、并发度、校准与筛选说明。
// 把这些信息写进 summary.md 第 1 节，确保读者一眼区分“正式全量”与“自定义冒烟/筛选运行”。
export interface SummaryReportMeta {
  modeLabel: string;
  isFullScale: boolean;
  seedCount: number;
  seedStart: number;
  plannedJobCount: number;
  executedJobCount: number;
  wallTimeMs: number;
  totalCpuMs: number;
  meanJobMs: number;
  workers: number;
  downgradedTo20: boolean;
  calibrationNote: string;
  ticks: number;
  filtersDescription: string;
}

// 按组、场景筛选行；variantTag 不传（undefined）时不限制变体标签，传入时精确匹配。
function pickRows(
  rows: readonly ExperimentRow[],
  groupId: string,
  scenarioId: string,
  variantTag?: string,
): ExperimentRow[] {
  return rows.filter((r) =>
    r.groupId === groupId
    && r.scenarioId === scenarioId
    && (variantTag === undefined || r.variantTag === variantTag));
}

// 生成单个表格单元格文本：无匹配行返回 '—'（诚实表示未覆盖），否则输出均值±标准差。
function metricCell(rows: readonly ExperimentRow[], metric: keyof MetricsSnapshot, digits = 1): string {
  if (rows.length === 0) return '—';
  return fmtMeanStd(meanAndStd(rows.map((r) => r[metric] as number)), digits);
}

// 构造宽表 Markdown：列为参与对比的各组，行为「场景 × 指标」组合，便于横向逐场景比较各组均值±标准差。
function buildWideMetricTable(
  scenarios: readonly string[],
  metrics: ReadonlyArray<{ key: keyof MetricsSnapshot; label: string; digits?: number }>,
  groups: ReadonlyArray<{ groupId: string; label: string; variantTag?: string }>,
  rows: readonly ExperimentRow[],
): string {
  const header = ['场景', '指标', ...groups.map((g) => g.label)];
  const lines = [
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
  ];
  for (const sc of scenarios) {
    for (const m of metrics) {
      const cells = groups.map((g) => metricCell(pickRows(rows, g.groupId, sc, g.variantTag), m.key, m.digits ?? 1));
      lines.push(`| ${sc} | ${m.label} | ${cells.join(' | ')} |`);
    }
  }
  return lines.join('\n');
}

// H1 判定（寿命聚簇减碎片）：比较 S2 下 G4_OURS 与 G1_FF、G2_BF 在 3 项碎片指标上的均值。
function judgeH1(rows: readonly ExperimentRow[]): string {
  const g4 = pickRows(rows, 'G4_OURS', 'S2');
  const g1 = pickRows(rows, 'G1_FF', 'S2');
  const g2 = pickRows(rows, 'G2_BF', 'S2');
  // 缺任何一方配对数据时明确声明无法判定，绝不在子集冒烟数据上强行下全量结论。
  if (!g4.length || !g1.length || !g2.length) return '本次执行未覆盖完整的 S2 G1/G2/G4 对比组，无法判定（不作全量结论）。';
  const m4 = meanAndStd(g4.map((r) => r.meanStrandedBytes)).mean;
  const m1 = meanAndStd(g1.map((r) => r.meanStrandedBytes)).mean;
  const m2 = meanAndStd(g2.map((r) => r.meanStrandedBytes)).mean;
  const r4 = meanAndStd(g4.map((r) => r.retainedPagePermille)).mean;
  const r1 = meanAndStd(g1.map((r) => r.retainedPagePermille)).mean;
  const r2 = meanAndStd(g2.map((r) => r.retainedPagePermille)).mean;
  const s4 = meanAndStd(g4.map((r) => r.strandedByteTicksPerFreedBlock)).mean;
  const s1 = meanAndStd(g1.map((r) => r.strandedByteTicksPerFreedBlock)).mean;
  const s2 = meanAndStd(g2.map((r) => r.strandedByteTicksPerFreedBlock)).mean;
  // 三项指标（平均滞留字节、半满滞留页‰、单位释放块滞留代价）越低越好；
  // 只有 G4 严格同时低于 G1 和 G2 才给该项记 1 分（wins 取值 0..3）。
  let wins = 0;
  if (m4 < m1 && m4 < m2) wins += 1;
  if (r4 < r1 && r4 < r2) wins += 1;
  if (s4 < s1 && s4 < s2) wins += 1;
  // 3 项全赢判“支持”，赢 1~2 项判“部分支持”，0 项判“未支持”。
  const verdict = wins === 3 ? '支持' : wins > 0 ? '部分支持' : '未支持';
  // 结论末尾强制附带准入率与释放块数对照，防止“拒绝分配导致账面碎片低”的误读。
  return `**${verdict}**（3 项碎片/滞留指标中 ${wins}/3 项 G4 同时低于 G1 与 G2：meanStrandedBytes G4=${m4.toFixed(0)} vs G1=${m1.toFixed(0)}/G2=${m2.toFixed(0)}；retainedPagePermille G4=${r4.toFixed(1)} vs G1=${r1.toFixed(1)}/G2=${r2.toFixed(1)}；strandedByteTicksPerFreedBlock G4=${s4.toFixed(0)} vs G1=${s1.toFixed(0)}/G2=${s2.toFixed(0)}）。准入率配对：G4=${meanAndStd(g4.map((r) => r.admissionRatePermille)).mean.toFixed(1)}‰、G1=${meanAndStd(g1.map((r) => r.admissionRatePermille)).mean.toFixed(1)}‰、G2=${meanAndStd(g2.map((r) => r.admissionRatePermille)).mean.toFixed(1)}‰，释放块数 G4=${meanAndStd(g4.map((r) => r.blocksFreedCount)).mean.toFixed(0)}。`;
}

// H2 判定（零预留共享防静态配额浪费）：在 S5 下对比 G4_OURS 与固定配额 G3_FQ 的准入、完成与 OOM 表现。
function judgeH2(rows: readonly ExperimentRow[]): string {
  const g4 = pickRows(rows, 'G4_OURS', 'S5');
  const g3 = pickRows(rows, 'G3_FQ', 'S5');
  if (!g4.length || !g3.length) return '本次执行未覆盖 S5 G3_FQ 与 G4_OURS 配对，无法判定。';
  const a4 = meanAndStd(g4.map((r) => r.admissionRatePermille)).mean;
  const a3 = meanAndStd(g3.map((r) => r.admissionRatePermille)).mean;
  const c4 = meanAndStd(g4.map((r) => r.completedTaskCount)).mean;
  const c3 = meanAndStd(g3.map((r) => r.completedTaskCount)).mean;
  const o4 = meanAndStd(g4.map((r) => r.oomRejectCount)).mean;
  const o3 = meanAndStd(g3.map((r) => r.oomRejectCount)).mean;
  // 三个正向占优条件：准入率更高 (a4>a3)、完成任务更多 (c4>c3)、最终 OOM 拒绝更少 (o4<o3)。
  const conds = [a4 > a3, c4 > c3, o4 < o3];
  const wins = conds.filter(Boolean).length;
  // 判定规则：若准入率不低于 G3 且 OOM 不多于 G3 且至少 2 项严格占优（wins≥2，涵盖 2 或 3 项）判“支持”；
  // 否则仅 1 项严格占优判“部分支持”；其余（0 项占优）判“未支持”。
  const verdict = a4 >= a3 && o4 <= o3 && wins >= 2 ? '支持' : wins === 1 ? '部分支持' : '未支持（本次实测未显著优于固定配额组）';
  return `**${verdict}**（准入率 G4=${a4.toFixed(1)}‰ vs G3=${a3.toFixed(1)}‰；完成任务数 G4=${c4.toFixed(1)} vs G3=${c3.toFixed(1)}；最终 OOM 拒绝 G4=${o4.toFixed(1)} vs G3=${o3.toFixed(1)}）。注意 G3 的 poolEmptyTimePermille 高属固定私有池切分预期现象。`;
}

// H3 判定（两个子命题分开如实陈述，不强行合并成单一通过/失败）：①寿命分区组合增量；②相位在线再学习。
function judgeH3(rows: readonly ExperimentRow[]): string {
  const g4s6 = pickRows(rows, 'G4_OURS', 'S6');
  const a1s6 = pickRows(rows, 'A1_NO_PROFILE', 'S6');
  const g4s2 = pickRows(rows, 'G4_OURS', 'S2');
  const g6s2 = pickRows(rows, 'G6_SITE_ONLY', 'S2');
  const parts: string[] = [];
  if (g4s6.length && a1s6.length) {
    // 再学习子命题（S6）：G4 平均相位滞后为正（能发生相位切换但有排空滞后成本），
    // 且关闭在线画像的 A1_NO_PROFILE 中“两次滞后均为 -1（从未翻转）”的种子占比达到 100%，则子命题成立。
    const lag4 = meanAndStd(g4s6.map((r) => r.phaseFlipLagMeanTicks)).mean;
    const a1NoFlipRatio = a1s6.filter((r) => r.phaseFlipLag1Ticks === -1 && r.phaseFlipLag2Ticks === -1).length / a1s6.length;
    const ok = lag4 > 0 && a1NoFlipRatio === 1;
    parts.push(`${ok ? '成立' : '部分/未成立'}：S6 在线学习再学习维度，G4 平均相位滞后 ${lag4.toFixed(1)} tick，A1 不翻转比例 ${(a1NoFlipRatio * 100).toFixed(1)}%`);
  } else {
    parts.push('S6 G4/A1 数据未全部覆盖，再学习维度不判定');
  }
  if (g4s2.length && g6s2.length) {
    // 组合增量子命题（S2）：G4 相对纯站点聚簇 G6_SITE_ONLY 的平均滞留字节更低记为正收益，未更低也如实写明。
    const m4 = meanAndStd(g4s2.map((r) => r.meanStrandedBytes)).mean;
    const m6 = meanAndStd(g6s2.map((r) => r.meanStrandedBytes)).mean;
    parts.push(`G4 vs G6 在 S2 的 meanStrandedBytes 为 ${m4.toFixed(0)} vs ${m6.toFixed(0)}（寿命选区与学习组合相对纯站点聚簇的差异${m4 < m6 ? '为正收益' : m4 > m6 ? '在本场景未体现优势，如实记录' : '持平'}）`);
  }
  return `**部分判定/见分项**（H3 为①寿命分区组合增量与②相位再学习两个子命题）：${parts.join('；')}。`;
}

// H4 判定（区域粒度 K 敏感性）：检验 K=3 相对 K=2 与 K=5 是否是合理折中。
function judgeH4(rows: readonly ExperimentRow[]): string {
  // 在 S1/S2/S5 中筛出同时具备 K2(variantTag='K2')、K3(复用主对比 G4_OURS)、K5(variantTag='K5') 三组数据的场景。
  const scenes = ['S1', 'S2', 'S5'].filter((s) =>
    pickRows(rows, 'G4_K2', s, 'K2').length && pickRows(rows, 'G4_OURS', s).length && pickRows(rows, 'G4_K5', s, 'K5').length);
  if (!scenes.length) return '本次执行未覆盖 K=2/3/5 同场景配对，无法判定（全量矩阵 K=3 复用主对比 G4_OURS）。';
  const lines: string[] = [];
  let k3Preferred = 0;
  for (const sc of scenes) {
    const m2 = meanAndStd(pickRows(rows, 'G4_K2', sc, 'K2').map((r) => r.meanStrandedBytes)).mean;
    const m3 = meanAndStd(pickRows(rows, 'G4_OURS', sc).map((r) => r.meanStrandedBytes)).mean;
    const m5 = meanAndStd(pickRows(rows, 'G4_K5', sc, 'K5').map((r) => r.meanStrandedBytes)).mean;
    // K=3 的平均滞留字节不高于 K=2 也不高于 K=5（允许持平）即记一次“K3 优选/并列最优”。
    if (m3 <= m2 && m3 <= m5) k3Preferred += 1;
    lines.push(`${sc}: K2=${m2.toFixed(0)} / K3=${m3.toFixed(0)} / K5=${m5.toFixed(0)} 字节`);
  }
  // 全部覆盖场景都满足判“支持”，部分场景满足判“部分支持”，全部不满足判“未支持（最优 K 随负载变化）”。
  const verdict = k3Preferred === scenes.length ? '支持' : k3Preferred > 0 ? '部分支持' : '未支持（最优 K 随负载变化）';
  return `**${verdict}**（meanStrandedBytes 对比：${lines.join('；')}）。`;
}

// T1 承载方式专项表：同时列出 t=0 裸夹具固定栈片规格与仿真结束快照均值，避免把初始静态分配与期末残留混为一谈。
function buildT1Table(rows: readonly ExperimentRow[]): string {
  // t=0 固定规格来自 §8.1 T1 裸夹具：KLT 内核栈 64+用户栈 32=96，ULT 4+32=36，LWP 16+32=48，FIBER 4+0=4。
  const order: Array<{ tag: string; kStack0: number; uStack0: number; total0: number }> = [
    { tag: 'KLT', kStack0: 64, uStack0: 32, total0: 96 },
    { tag: 'ULT', kStack0: 4, uStack0: 32, total0: 36 },
    { tag: 'LWP', kStack0: 16, uStack0: 32, total0: 48 },
    { tag: 'FIBER', kStack0: 4, uStack0: 0, total0: 4 },
  ];
  const lines = [
    '| 承载模型 | t=0 内核栈片数 | t=0 用户栈片数 | t=0 总栈片数 | 期末内核栈片数均值 | 期末栈池物理片均值 | 内核切换次数 | ULT/协程切换次数 | 连带阻塞停滞 tick | 完成执行流数 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const item of order) {
    // 匹配 T1 下对应承载模型：兼容 variantTag 等于标签（如 'KLT'）或 groupId 以 '__KLT' 结尾两种命名。
    const list = rows.filter((r) => r.scenarioId === 'T1' && (r.variantTag === item.tag || r.groupId.endsWith(`__${item.tag}`)));
    lines.push(`| ${item.tag} | ${item.kStack0} | ${item.uStack0} | ${item.total0} | ${metricCell(list, 'kernelStackPagesUsed')} | ${metricCell(list, 'stackPagesInInfrastructurePool')} | ${metricCell(list, 'contextSwitchCount')} | ${metricCell(list, 'ultSwitchCount')} | ${metricCell(list, 'carrierBlockCascadeTicks')} | ${metricCell(list, 'completedTaskCount')} |`);
  }
  // 脚注解释双口径差异来源：执行流退出后栈片归还 FreePool，因此期末物理栈片均值可能低于 t=0 固定投入。
  lines.push('\n> 注：t=0 四列来自 T1 裸夹具固定规格（§8.1 96/36/48/4 片总栈、64/4/16/4 片内核栈），期末四列来自实际仿真结束快照，执行流退出后栈片归还 FreePool 故期末值可回落，两个口径同时列出防混淆。');
  return lines.join('\n');
}

// 汇总中文 Markdown 报告生成器（纯函数）：输入实际执行行与运行元数据，按固定章节拼装字符串数组后 join。
export function buildSummaryMarkdown(rows: readonly ExperimentRow[], meta: SummaryReportMeta): string {
  const out: string[] = [];
  out.push('# SimOS 无头对比实验自动汇总报告（设计 v2.5.5 §8）');
  out.push('');
  // 第 1 节：实验模式与规模声明——按优先级三选一（非全量警告 > 全量但降为 20 种子说明 > 正常全量确认）。
  // 互斥分支保证非全量运行时永远把“不是全量 2310 局正式结果”放在最醒目位置，诚实口径不隐瞒。
  out.push('## 1. 实验模式与规模声明');
  out.push('');
  out.push(`- **本次模式**：**${meta.modeLabel}**`);
  if (!meta.isFullScale) {
    out.push(`- ⚠️ **非全量实验声明**：本次实际执行为自定义/冒烟或筛选运行，**不是全量 2310 局正式结果**（计划每种子 77 组合，本次种子数 ${meta.seedCount}，完整展开对应计划 ${meta.plannedJobCount} 局，实际执行 **${meta.executedJobCount} 局**）。不得冒充 30 种子 / 2310 局全量数据。`);
  } else if (meta.downgradedTo20) {
    out.push('- ⚠️ **降种子说明（§13.2 规则）**：D5 实测折算单局平均耗时超过 5s 阈值，已按方案预案将正式种子数从 **30 种子（2310 局）降为 20 种子（1540 局）**，本文所有结论均基于 20 种子口径，PPT 引用时须同步写“20 种子 / 1540 局”。');
  } else {
    out.push(`- ✅ **全量口径**：${meta.seedCount} 种子（seed = ${meta.seedStart} .. ${meta.seedStart + meta.seedCount - 1}），单种子 77 组合 × ${meta.seedCount} = **${meta.plannedJobCount} 局**，本次实际执行 **${meta.executedJobCount} 局**。`);
  }
  // 补充运行环境、墙钟与 CPU 时间、校准记录及可复现性/防偏差口径承诺；筛选与校准为空时跳过对应行。
  if (meta.filtersDescription) out.push(`- 额外筛选条件：${meta.filtersDescription}`);
  out.push(`- 单局模拟时长：T = ${meta.ticks} tick（全整数确定性推进，CPU 核数默认 8）；并行 worker 数：${meta.workers}。`);
  out.push(`- 总墙钟耗时：**${(meta.wallTimeMs / 1000).toFixed(2)} s**；单局平均 CPU 耗时：**${(meta.meanJobMs / 1000).toFixed(3)} s/局**（累计单局 CPU 时间 ${(meta.totalCpuMs / 1000).toFixed(1)} s，不含校准开销）。`);
  if (meta.calibrationNote) out.push(`- 种子决策校准记录：${meta.calibrationNote}`);
  out.push('- 结果可复现性：所有行收齐后统一按 `(groupId, scenarioId, seed)`（`variantTag` 兜底）字典序排序再写出 CSV，worker 完成先后顺序不影响文件字节内容。');
  out.push('- 指标口径承诺：碎片化指标均与 `admissionRatePermille` / `blocksFreedCount` / `spawnPendingAtEnd` 成对出现，杜绝“少放块显干净”偏差；H1~H4 为可证伪假设，结论完全由本次实测均值生成，不篡改负载、不硬编赢。');
  out.push('');

  // 第 2 节复用的 5 个主对比组：G1 首次适应、G2 最佳适应、G3 固定配额、G6 纯站点聚簇、G4 本方案。
  const mainGroups = [
    { groupId: 'G1_FF', label: 'G1_FF' },
    { groupId: 'G2_BF', label: 'G2_BF' },
    { groupId: 'G3_FQ', label: 'G3_FQ' },
    { groupId: 'G6_SITE_ONLY', label: 'G6_SITE_ONLY' },
    { groupId: 'G4_OURS', label: 'G4_OURS（本方案）' },
  ];

  // 第 2 节主对比：2.1 给碎片/滞留与整片腾空指标，2.2 紧跟准入率/OOM/释放块/完成任务/期末排队配对表。
  out.push('## 2. 主对比组（5 组 × S1~S6，均值 ± 标准差）');
  out.push('');
  out.push('### 2.1 碎片/滞留线主指标（须与 2.2 准入/吞吐配对阅读）');
  out.push('');
  out.push(buildWideMetricTable(['S1', 'S2', 'S3', 'S4', 'S5', 'S6'], [
    { key: 'meanStrandedBytes', label: '平均滞留字节' },
    { key: 'retainedPagePermille', label: '半满滞留页‰' },
    { key: 'strandedByteTicksPerFreedBlock', label: '单位释放块滞留代价(字节·tick)' },
    { key: 'slabPagesRecycled', label: 'Slab 整片腾空周转次数' },
  ], mainGroups, rows));
  out.push('');
  out.push('### 2.2 准入率与释放吞吐配对指标');
  out.push('');
  out.push(buildWideMetricTable(['S1', 'S2', 'S3', 'S4', 'S5', 'S6'], [
    { key: 'admissionRatePermille', label: '申请准入率‰' },
    { key: 'oomRejectCount', label: '最终 OOM 拒绝次数' },
    { key: 'blocksFreedCount', label: '正常释放块数' },
    { key: 'completedTaskCount', label: '完成执行流数' },
    { key: 'spawnPendingAtEnd', label: '期末排队未建流数' },
  ], mainGroups, rows));
  out.push('');

  // 第 3 节：留出验证集 H-S1/H-S2（调参过程从不使用，用于检验过拟合并如实报告泛化表现）。
  out.push('## 3. 留出验证集 H-S1 / H-S2（从不参与调参，如实报告）');
  out.push('');
  out.push(buildWideMetricTable(['H-S1', 'H-S2'], [
    { key: 'meanStrandedBytes', label: '平均滞留字节' },
    { key: 'retainedPagePermille', label: '半满滞留页‰' },
    { key: 'strandedByteTicksPerFreedBlock', label: '单位释放块滞留代价' },
    { key: 'admissionRatePermille', label: '申请准入率‰' },
    { key: 'blocksFreedCount', label: '正常释放块数' },
  ], mainGroups, rows));
  out.push('');

  // 第 4 节：G4 单开关消融组 abGroups（A1~A5 每次只关闭一个机制，其余全开），在 S2/S4/S5 观察各自贡献。
  out.push('## 4. G4 单开关消融（A1~A5 vs G4_OURS）');
  out.push('');
  const abGroups = [
    { groupId: 'G4_OURS', label: 'G4_OURS' },
    { groupId: 'A1_NO_PROFILE', label: 'A1 关在线画像' },
    { groupId: 'A2_NO_BEHAV', label: 'A2 关行为先验' },
    { groupId: 'A3_NO_ANCHOR', label: 'A3 关锚点LRU' },
    { groupId: 'A4_NO_CLUSTER', label: 'A4 关上下文聚簇' },
    { groupId: 'A5_NO_COMPACT', label: 'A5 关合并腾空' },
  ];
  out.push(buildWideMetricTable(['S2', 'S4', 'S5'], [
    { key: 'meanStrandedBytes', label: '平均滞留字节' },
    { key: 'strandedByteTicksPerFreedBlock', label: '单位释放滞留代价' },
    { key: 'admissionRatePermille', label: '准入率‰' },
    { key: 'movedSlots', label: '整理搬移槽数' },
  ], abGroups, rows));
  out.push('');
  // 4.1 S6 相位翻转消融：专门取 G4 与 A1 在 S6 的行，为下方“重点现象”文字说明准备数据。
  out.push('### 4.1 S6 相位翻转与在线学习再学习消融');
  out.push('');
  const g4s6 = pickRows(rows, 'G4_OURS', 'S6');
  const a1s6 = pickRows(rows, 'A1_NO_PROFILE', 'S6');
  const lagNote = a1s6.length && a1s6.every((r) => r.phaseFlipLag1Ticks === -1)
    ? `**重点现象**：A1_NO_PROFILE 在 S6 两次相位翻转滞后均为 **-1（至 20000 tick 结束从未满足连续 100 tick 目标档，即相位内永不翻转）**${g4s6.length ? `；而 G4_OURS 两次滞后实测为 **${metricCell(g4s6, 'phaseFlipLag1Ticks')}** 与 **${metricCell(g4s6, 'phaseFlipLag2Ticks')} tick（均值 ${metricCell(g4s6, 'phaseFlipLagMeanTicks')}，数千 tick 量级）**，直观体现 32 样本滑窗在线画像对同一 ` + 'allocSiteId' + ` 寿命相位切换的可跟踪性与排空滞后物理成本。` : '。'}`
    : 'A1 或 G4 在 S6 的数据未完整覆盖。';
  out.push(lagNote);
  out.push('');
  out.push(buildWideMetricTable(['S6'], [
    { key: 'phaseFlipLag1Ticks', label: '第1次翻转滞后(t_switch=5000→FAST)' },
    { key: 'phaseFlipLag2Ticks', label: '第2次翻转滞后(t_switch=12000→SLOW)' },
    { key: 'phaseFlipLagMeanTicks', label: '平均翻转滞后' },
    { key: 'meanStrandedBytes', label: '平均滞留字节' },
  ], abGroups, rows));
  out.push('');

  // 第 5 节 K 敏感性：K2/K5 用独立变体组 G4_K2('K2')、G4_K5('K5')，K=3 直接复用主对比 G4_OURS（不重复跑相同配置）。
  out.push('## 5. 区域粒度 K 敏感性（K=2 / K=3 / K=5）');
  out.push('');
  const kGroups = [
    { groupId: 'G4_K2', label: 'K=2（G4_K2）', variantTag: 'K2' },
    { groupId: 'G4_OURS', label: 'K=3（主对比 G4_OURS）' },
    { groupId: 'G4_K5', label: 'K=5（G4_K5）', variantTag: 'K5' },
  ];
  out.push(buildWideMetricTable(['S1', 'S2', 'S5'], [
    { key: 'meanStrandedBytes', label: '平均滞留字节' },
    { key: 'retainedPagePermille', label: '半满滞留页‰' },
    { key: 'strandedWastePermille', label: '时间平均滞留浪费‰' },
    { key: 'sizeRoundingWasteBytes', label: '期末尺寸取整浪费字节' },
    { key: 'admissionRatePermille', label: '准入率‰' },
    { key: 'blocksFreedCount', label: '正常释放块数' },
  ], kGroups, rows));
  out.push('');

  // 第 6 节 G5 先知参考：先写“非理论上界”声明，再对比 G1/G6/G4/G5 在 S2/S5/S6 指标及 S6 平均相位滞后。
  out.push('## 6. G5_ORACLE（Oracle-Life 先知意图寿命档参考）');
  out.push('');
  out.push('> **诚实定位声明**：G5 只作“先知意图寿命标签参考”（实验图中灰色虚线），**绝不是理论上界**。真实 freeTick 受调度、锁、I/O、OOM 重试与策略干预影响，且即便意图档完全准确，固定尺寸档、同进程纯度与选页启发也不保证数学全局最优。');
  out.push('');
  const g5Groups = [
    { groupId: 'G1_FF', label: 'G1_FF' },
    { groupId: 'G6_SITE_ONLY', label: 'G6_SITE_ONLY' },
    { groupId: 'G4_OURS', label: 'G4_OURS' },
    { groupId: 'G5_ORACLE', label: 'G5_ORACLE（参考）' },
  ];
  out.push(buildWideMetricTable(['S2', 'S5', 'S6'], [
    { key: 'meanStrandedBytes', label: '平均滞留字节' },
    { key: 'retainedPagePermille', label: '半满滞留页‰' },
    { key: 'admissionRatePermille', label: '准入率‰' },
    { key: 'blocksFreedCount', label: '正常释放块数' },
  ], g5Groups, rows));
  out.push('');
  // 滞后对比补充一句机理说明：先知直接读相位冻结区间标签，不需要像在线滑窗画像那样积累新样本替换旧样本。
  out.push(`G5 与 G4 在 S6 的平均相位翻转滞后对比：G4_OURS = ${metricCell(pickRows(rows, 'G4_OURS', 'S6'), 'phaseFlipLagMeanTicks')} tick，G5_ORACLE = ${metricCell(pickRows(rows, 'G5_ORACLE', 'S6'), 'phaseFlipLagMeanTicks')} tick（先知标签直接取自相位冻结区间，无滑窗样本累积排空过程）。`);
  out.push('');

  // 第 7 节进程/线程全形态专项：7.1 T1 四种栈承载；7.2 T2 在 S3 混合负载比 RR 与 PRIORITY；7.3 T3 比 M=16 下 N=2 与 N=4。
  out.push('## 7. 进程/线程全形态专项（T1 / T2 / T3）');
  out.push('');
  out.push('### 7.1 T1：16 执行流四种承载方式（栈物理片与切换对比）');
  out.push('');
  out.push(buildT1Table(rows));
  out.push('');
  out.push('### 7.2 T2：S3 混合负载 RR vs PRIORITY');
  out.push('');
  out.push(buildWideMetricTable(['T2'], [
    { key: 'contextSwitchCount', label: '内核切换次数' },
    { key: 'ultSwitchCount', label: '用户态切换次数' },
    { key: 'deadlineMissCount', label: '实时违约数' },
    { key: 'completedTaskCount', label: '完成任务数' },
    { key: 'kernelDebtTicksTotal', label: '内核债务总 tick' },
  ], [
    { groupId: 'G4_OURS__RR', label: 'RR', variantTag: 'RR' },
    { groupId: 'G4_OURS__PRIORITY', label: 'PRIORITY', variantTag: 'PRIORITY' },
  ], rows));
  out.push('');
  out.push('### 7.3 T3：M=16 静态映射 N=2 vs N=4（栈开销与连带停滞权衡）');
  out.push('');
  out.push(buildWideMetricTable(['T3'], [
    { key: 'kernelStackPagesUsed', label: '期末内核栈片数' },
    { key: 'stackPagesInInfrastructurePool', label: '期末栈池总片数' },
    { key: 'carrierBlockCascadeTicks', label: '连带阻塞停滞 tick' },
    { key: 'completedTaskCount', label: '完成任务数' },
  ], [
    { groupId: 'G4_OURS__N2', label: 'N=2（M:N = 16:2）', variantTag: 'N=2' },
    { groupId: 'G4_OURS__N4', label: 'N=4（M:N = 16:4）', variantTag: 'N=4' },
  ], rows));
  out.push('');

  // 第 8 节：调用 judgeH1~judgeH4 生成四条可证伪假设结论，全部基于本次实测均值计算；末尾附产物索引。
  out.push('## 8. H1~H4 可证伪研究假设结论（按 §8.0 诚实口径）');
  out.push('');
  out.push(`- **H1（寿命聚簇减碎片，S2 G4 vs G1/G2）**：${judgeH1(rows)}`);
  out.push(`- **H2（零预留共享防静态配额浪费，S5 G4 vs G3_FQ）**：${judgeH2(rows)}`);
  out.push(`- **H3（寿命学习的增量与再学习能力）**：${judgeH3(rows)}`);
  out.push(`- **H4（区域粒度 K=3 合理折中）**：${judgeH4(rows)}`);
  out.push('');
  out.push('---');
  out.push('附：完整 41 项期末/时间平均指标的逐组均值与标准差见同目录 `summary.csv`，逐种子原始数据与 16 位运行指纹见 `raw_runs.csv`，矢量图见 `figures/capacity_lines.svg` 与 `figures/lifetime_lines.svg`。');
  out.push('');
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// SVG 矢量图（纯 TS 生成，配色遵循方案 §7.1 色板）
// ---------------------------------------------------------------------------

// SimOS 方案统一色板（§7.1）：快寿命珊瑚橙、普通绿、慢寿命蓝、强调青，以及中性灰/深色文字/琥珀色/浅网格线。
const PALETTE = {
  fast: '#FF6B4A',
  normal: '#10B981',
  slow: '#3B82F6',
  accent: '#38BDF8',
  gray: '#64748B',
  dark: '#1E293B',
  amber: '#FBBF24',
  grid: '#CBD5E1',
};

// XML 特殊字符转义：必须先转义 '&'，否则后续生成的 '&lt;' 等实体会被二次转义成 '&amp;lt;'。
function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// 图内横轴短标签：先按 '__' 截掉变体后缀（如 G4_OURS__RR 归为 G4_OURS 基组），再映射成简短组号避免标签重叠。
export function shortGroupLabel(groupId: string): string {
  const base = groupId.split('__')[0] ?? groupId;
  const map: Record<string, string> = {
    G1_FF: 'G1', G2_BF: 'G2', G3_FQ: 'G3', G6_SITE_ONLY: 'G6', G4_OURS: 'G4', G5_ORACLE: 'G5',
    A1_NO_PROFILE: 'A1', A2_NO_BEHAV: 'A2', A3_NO_ANCHOR: 'A3', A4_NO_CLUSTER: 'A4', A5_NO_COMPACT: 'A5',
    G4_K2: 'K2', G4_K5: 'K5',
  };
  // 未列入映射表的基组直接回退显示基组名本身。
  return map[base] ?? base;
}

// 计算“整齐步长”坐标轴刻度数组：步长取 1/2/5/10 × 10^n 形式，使刻度易读且覆盖最大值。
function axisTicks(maxVal: number, count = 4): number[] {
  // maxVal 非正数时兜底为 1，保证下面 Math.log10 不会因 log(0) 或负数产生 -Infinity/NaN。
  const safeMax = maxVal > 0 ? maxVal : 1;
  const rawStep = safeMax / count;
  // 拆成数量级 mag（10 的整数次幂）与归一化系数 norm（位于 [1,10) 区间）。
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const norm = rawStep / mag;
  // 将 norm 向上归入 1、2、5、10 四档整齐系数，再乘回数量级得到整齐步长 step。
  const stepNorm = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  const step = stepNorm * mag;
  const ticks: number[] = [];
  // 从 0 起步长累加；上界乘 1.0001 微小裕量以容忍浮点累加误差；round(v*1000)/1000 清除二进制浮点尾差。
  for (let v = 0; v <= maxVal * 1.0001; v += step) ticks.push(Math.round(v * 1000) / 1000);
  // 若循环一个刻度都没生成或最后刻度仍小于 maxVal，补上一个向上取整到 step 整数倍的末端刻度保证覆盖最大值。
  if (ticks.length === 0 || ticks[ticks.length - 1]! < maxVal) ticks.push(Math.ceil(maxVal / step) * step);
  return ticks;
}

// 坐标轴刻度紧凑格式化：百万级加 M 后缀、千级加 k 后缀，其余保留最多 1 位小数，防止长数字挤占绘图区。
function fmtTick(v: number): string {
  if (Math.abs(v) >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (Math.abs(v) >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v * 10) / 10);
}

/** 容量线对比图：左 S5（或回退 S2/S1）meanStrandedBytes 柱状 + 准入率折线双轴；右单位释放块滞留代价条形。 */
export function renderCapacitySvg(rows: readonly ExperimentRow[]): string {
  // 场景选取回退链：优先固定配额受压场景 S5，未跑 S5 则回退 S2、再回退 S1；groups 只保留在所选场景有数据的组。
  // 这样部分冒烟实验也能出图且不画空柱组，全量运行时固定选中 S5 与完整 5 组。
  const mainOrder = ['G1_FF', 'G2_BF', 'G3_FQ', 'G6_SITE_ONLY', 'G4_OURS'];
  const scene = ['S5', 'S2', 'S1'].find((s) => mainOrder.some((g) => pickRows(rows, g, s).length > 0)) ?? 'S5';
  const groups = mainOrder.filter((g) => pickRows(rows, g, scene).length > 0);

  // 画布与根 SVG 骨架：1240×760 逻辑坐标 viewBox（无损缩放可直接放 PPT），白底与中英文字体栈。
  const W = 1240;
  const H = 760;
  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Microsoft YaHei, PingFang SC, Segoe UI, sans-serif">`);
  parts.push(`<rect width="${W}" height="${H}" fill="#FFFFFF"/>`);
  // 主标题标明所选场景与均值±标准差口径，副标题写明碎片指标与准入率配对展示的防偏差原则。
  parts.push(`<text x="${W / 2}" y="34" text-anchor="middle" font-size="22" font-weight="bold" fill="${PALETTE.dark}">容量线对比：滞留碎片 vs 准入率配对（${scene} 场景均值 ± 标准差）</text>`);
  parts.push(`<text x="${W / 2}" y="58" text-anchor="middle" font-size="13" fill="${PALETTE.gray}">防准入偏差口径：碎片滞留指标与申请准入率 / 释放吞吐同时呈现（误差棒为标准差）</text>`);

  // 左子图：滞留字节柱 + 准入率折线
  // 绘图区像素范围：x∈[95,545]，y∈[130,540]（SVG 坐标 y 向下增长，所以 plotBottom 对应数值 0、plotTop 对应满量程）。
  const leftX0 = 95, leftX1 = 545, plotTop = 130, plotBottom = 540;
  parts.push(`<text x="${(leftX0 + leftX1) / 2}" y="98" text-anchor="middle" font-size="16" font-weight="bold" fill="${PALETTE.dark}">A. 平均滞留字节（柱，左轴）与准入率（线，右轴‰）</text>`);

  // 左轴（平均滞留字节）量程取各组 mean+std 的最大值（至少为 1），保证误差棒顶端不超出绘图区顶部。
  // niceLeftMax 取整齐刻度数组最后一项作为线性映射分母，使最上方网格线正好落在绘图区顶端。
  const barVals = groups.map((g) => meanAndStd(pickRows(rows, g, scene).map((r) => r.meanStrandedBytes)));
  const maxBar = Math.max(1, ...barVals.map((m) => m.mean + m.std));
  const leftTicks = axisTicks(maxBar, 4);
  const niceLeftMax = leftTicks[leftTicks.length - 1]!;
  // 画左轴横向网格线与左侧刻度文字：数值 t 按线性比例 t/niceLeftMax 从底部向上换算成 y 坐标。
  for (const t of leftTicks) {
    const y = plotBottom - (t / niceLeftMax) * (plotBottom - plotTop);
    parts.push(`<line x1="${leftX0}" y1="${y}" x2="${leftX1}" y2="${y}" stroke="${PALETTE.grid}" stroke-width="1"/>`);
    parts.push(`<text x="${leftX0 - 8}" y="${y + 4}" text-anchor="end" font-size="12" fill="${PALETTE.gray}">${fmtTick(t)}</text>`);
  }
  // 右轴刻度 0..1000‰
  // 按 250‰ 步长标 0/250/500/750/1000 五档蓝色文字，与准入率千分比定义域一致。
  for (let permille = 0; permille <= 1000; permille += 250) {
    const y = plotBottom - (permille / 1000) * (plotBottom - plotTop);
    parts.push(`<text x="${leftX1 + 8}" y="${y + 4}" text-anchor="start" font-size="12" fill="${PALETTE.slow}">${permille}‰</text>`);
  }

  // 画左子图三条外框轴线：左侧深色纵轴、右侧蓝色纵轴（提示准入率用右轴读数）、底部横轴。
  parts.push(`<line x1="${leftX0}" y1="${plotTop}" x2="${leftX0}" y2="${plotBottom}" stroke="${PALETTE.dark}" stroke-width="1.5"/>`);
  parts.push(`<line x1="${leftX1}" y1="${plotTop}" x2="${leftX1}" y2="${plotBottom}" stroke="${PALETTE.slow}" stroke-width="1.5"/>`);
  parts.push(`<line x1="${leftX0}" y1="${plotBottom}" x2="${leftX1}" y2="${plotBottom}" stroke="${PALETTE.dark}" stroke-width="1.5"/>`);

  // 组槽位布局：每组分得等宽 slotW，柱宽取 min(52, 52% 槽宽) 并居中于槽中心 cx。
  const slotW = (leftX1 - leftX0) / Math.max(1, groups.length);
  const barW = Math.min(52, slotW * 0.52);
  const barColors = [PALETTE.gray, PALETTE.slow, PALETTE.amber, PALETTE.accent, PALETTE.normal, PALETTE.fast];
  const linePts: Array<[number, number]> = [];
  groups.forEach((g, idx) => {
    // 滞留均值柱：顶边 y=plotBottom-h，高 h（负值保护 Math.max(0, h)）；cx - barW/2 使矩形相对组中心居中。
    const cx = leftX0 + slotW * (idx + 0.5);
    const ms = barVals[idx]!;
    const h = (ms.mean / niceLeftMax) * (plotBottom - plotTop);
    const color = barColors[idx % barColors.length]!;
    parts.push(`<rect x="${cx - barW / 2}" y="${plotBottom - h}" width="${barW}" height="${Math.max(0, h)}" fill="${color}" fill-opacity="0.88"/>`);
    // 标准差误差棒：竖线从均值+std 画到均值-std（下界钳制到基线 plotBottom 防止均值小于 std 时画穿横轴），顶端加短横帽与数值标签。
    const errH = (ms.std / niceLeftMax) * (plotBottom - plotTop);
    parts.push(`<line x1="${cx}" y1="${plotBottom - h - errH}" x2="${cx}" y2="${plotBottom - Math.max(0, h - errH)}" stroke="${PALETTE.dark}" stroke-width="1.2"/>`);
    parts.push(`<line x1="${cx - 6}" y1="${plotBottom - h - errH}" x2="${cx + 6}" y2="${plotBottom - h - errH}" stroke="${PALETTE.dark}" stroke-width="1.2"/>`);
    parts.push(`<text x="${cx}" y="${plotBottom - h - errH - 7}" text-anchor="middle" font-size="11" fill="${PALETTE.dark}">${fmtTick(ms.mean)}</text>`);
    // 横轴组简称放在横轴下方 24px 处，经 escapeXml 防止特殊字符破坏 XML。
    parts.push(`<text x="${cx}" y="${plotBottom + 24}" text-anchor="middle" font-size="14" font-weight="bold" fill="${PALETTE.dark}">${escapeXml(shortGroupLabel(g))}</text>`);

    // 准入率折线顶点：同一组中心 x=cx，y 按右轴 0..1000‰ 映射（adm 先钳制在 [0,1000] 防止异常值飞出绘图区）。
    const adm = meanAndStd(pickRows(rows, g, scene).map((r) => r.admissionRatePermille)).mean;
    const ly = plotBottom - (Math.min(1000, Math.max(0, adm)) / 1000) * (plotBottom - plotTop);
    linePts.push([cx, ly]);
  });
  // 至少 2 个点才连线（单个点无法构成折线段）；顶点用白底蓝边圆点标记，数值标签放在圆点上方 10px。
  // 标签 y 用 Math.max(plotTop + 12, y - 10) 钳制，避免准入率接近 1000‰ 时文字顶进子图标题区域。
  if (linePts.length > 1) {
    parts.push(`<polyline points="${linePts.map((p) => `${p[0]},${p[1]}`).join(' ')}" fill="none" stroke="${PALETTE.slow}" stroke-width="2.5"/>`);
  }
  linePts.forEach(([x, y], idx) => {
    const g = groups[idx]!;
    const adm = meanAndStd(pickRows(rows, g, scene).map((r) => r.admissionRatePermille)).mean;
    parts.push(`<circle cx="${x}" cy="${y}" r="4.5" fill="#FFFFFF" stroke="${PALETTE.slow}" stroke-width="2.5"/>`);
    parts.push(`<text x="${x}" y="${Math.max(plotTop + 12, y - 10)}" text-anchor="middle" font-size="11" font-weight="bold" fill="${PALETTE.slow}">${adm.toFixed(0)}</text>`);
  });

  // 右子图：strandedByteTicksPerFreedBlock 横向条形（最不易重叠）
  // 右子图横向条形区 x∈[775,1165]：长数字标签放在条末端右侧，横向排布比纵向柱下方堆长数字更不易重叠。
  const rX0 = 775, rX1 = 1165;
  parts.push(`<text x="${(rX0 + rX1) / 2}" y="98" text-anchor="middle" font-size="16" font-weight="bold" fill="${PALETTE.dark}">B. 单位正常释放块滞留代价（字节·tick/块）</text>`);
  // 条长缩放分母 maxSb 取各组 mean+std 最大值（与左图一致预留余量防溢出），条宽本身按各组均值 ms.mean 绘制。
  const sbVals = groups.map((g) => meanAndStd(pickRows(rows, g, scene).map((r) => r.strandedByteTicksPerFreedBlock)));
  const maxSb = Math.max(1, ...sbVals.map((m) => m.mean + m.std));
  // 每组垂直均匀分布：rowH 为扣除顶部 20px 后的平均行高，yCenter 落在每行正中，条高固定 32px、圆角 3px。
  const rowH = (plotBottom - plotTop - 20) / Math.max(1, groups.length);
  sbVals.forEach((ms, idx) => {
    const yCenter = plotTop + 30 + rowH * (idx + 0.5);
    const w = (ms.mean / maxSb) * (rX1 - rX0);
    const color = barColors[idx % barColors.length]!;
    parts.push(`<text x="${rX0 - 12}" y="${yCenter + 5}" text-anchor="end" font-size="14" font-weight="bold" fill="${PALETTE.dark}">${escapeXml(shortGroupLabel(groups[idx]!))}</text>`);
    parts.push(`<rect x="${rX0}" y="${yCenter - 16}" width="${Math.max(0, w)}" height="32" rx="3" fill="${color}" fill-opacity="0.88"/>`);
    // 数值标签默认紧跟条尾右侧 8px；用 Math.min(rX1 - 40, rX0 + w) 限制起点防止最长条的标签超出右画布边界。
    parts.push(`<text x="${Math.min(rX1 - 40, rX0 + w) + 8}" y="${yCenter + 5}" text-anchor="start" font-size="12" fill="${PALETTE.dark}">${fmtTick(ms.mean)}</text>`);
  });
  parts.push(`<line x1="${rX0}" y1="${plotTop}" x2="${rX0}" y2="${plotBottom}" stroke="${PALETTE.dark}" stroke-width="1.5"/>`);
  parts.push(`<line x1="${rX0}" y1="${plotBottom}" x2="${rX1}" y2="${plotBottom}" stroke="${PALETTE.dark}" stroke-width="1.5"/>`);

  // 底部图例与脚注
  // 图例行（y≈618）：色块+文字解释柱/条及标准差竖线，折线+圆点样例解释蓝色准入率线读取右轴千分比。
  parts.push(`<rect x="120" y="610" width="16" height="16" fill="${PALETTE.normal}"/>`);
  parts.push(`<text x="142" y="623" font-size="13" fill="${PALETTE.dark}">柱/条：滞留或单位滞留代价均值（黑竖线为标准差）</text>`);
  parts.push(`<line x1="480" y1="618" x2="512" y2="618" stroke="${PALETTE.slow}" stroke-width="2.5"/>`);
  parts.push(`<circle cx="496" cy="618" r="4" fill="#FFFFFF" stroke="${PALETTE.slow}" stroke-width="2"/>`);
  parts.push(`<text x="520" y="623" font-size="13" fill="${PALETTE.dark}">蓝线：申请准入率（‰，右轴 0~1000‰）</text>`);
  // 三行居中脚注：横轴简称全称对照、实际数据源局数（显式声明非全量时不能当 2310 局结论）、统一色板色值。
  parts.push(`<text x="620" y="655" text-anchor="middle" font-size="13" fill="${PALETTE.gray}">横轴简称：G1=First-Fit, G2=Best-Fit, G3=固定配额, G6=纯站点聚簇, G4=本方案（零预留寿命聚簇）</text>`);
  parts.push(`<text x="620" y="680" text-anchor="middle" font-size="13" fill="${PALETTE.gray}">数据源：本次实际执行的 ${rows.length} 局 raw_runs（具体模式见 summary.md，未跑全量时不代表 2310 局结论）</text>`);
  parts.push(`<text x="620" y="706" text-anchor="middle" font-size="13" fill="${PALETTE.gray}">配色：快 #FF6B4A / 普通 #10B981 / 慢 #3B82F6 / 强调 #38BDF8（SimOS 方案统一色板）</text>`);
  parts.push('</svg>');
  // 各 SVG 标签用 '\n' 连接并在末尾补换行，保证文件以换行符结尾且格式稳定。
  return parts.join('\n') + '\n';
}

/** 寿命线对比图：左 S6 相位翻转滞后对比（-1 显式标“未翻转”）；右 S4/S2 整片腾空周转与释放吞吐。 */
export function renderLifetimeSvg(rows: readonly ExperimentRow[]): string {
  // 画布骨架与容量图一致（1240×760 白底矢量画布），主标题点明左右两幅子图主题，副标题精确定义滞后与 -1 哨兵含义。
  const W = 1240;
  const H = 760;
  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Microsoft YaHei, PingFang SC, Segoe UI, sans-serif">`);
  parts.push(`<rect width="${W}" height="${H}" fill="#FFFFFF"/>`);
  parts.push(`<text x="${W / 2}" y="34" text-anchor="middle" font-size="22" font-weight="bold" fill="${PALETTE.dark}">寿命线对比：S6 相位再学习与整片腾空 / 释放吞吐</text>`);
  parts.push(`<text x="${W / 2}" y="58" text-anchor="middle" font-size="13" fill="${PALETTE.gray}">滞后定义：t_switch 后首次连续 100 tick 判定为目标寿命档的时刻差；-1 表示 T=20000 内未翻转（不进入均值高度）</text>`);

  // 左子图：S6 滞后分组柱
  // 左子图对比 4 个代表组（本方案与 3 个消融组）在 S6 的相位翻转滞后，过滤出实际有 S6 数据的组。
  const s6GroupsOrder = ['G4_OURS', 'A1_NO_PROFILE', 'A2_NO_BEHAV', 'A5_NO_COMPACT'];
  const s6Groups = s6GroupsOrder.filter((g) => pickRows(rows, g, 'S6').length > 0);
  parts.push(`<text x="315" y="98" text-anchor="middle" font-size="16" font-weight="bold" fill="${PALETTE.dark}">A. S6 两次相位翻转滞后对比（tick）</text>`);
  // 绘图区坐标 x∈[95,550]、y∈[140,540]（顶部多留 140px 给标题与图例）。
  const lx0 = 95, lx1 = 550, top = 140, bottom = 540;
  // 纵轴最大值只从 >=0 的真实滞后值里收集计算，严格排除 -1“未翻转”哨兵，避免负数拉偏量程。
  const allLags: number[] = [];
  for (const g of s6Groups) {
    for (const r of pickRows(rows, g, 'S6')) {
      if (r.phaseFlipLag1Ticks >= 0) allLags.push(r.phaseFlipLag1Ticks);
      if (r.phaseFlipLag2Ticks >= 0) allLags.push(r.phaseFlipLag2Ticks);
    }
  }
  // maxLag 下限兜底为 1000 tick（即使全是小滞后或空数组坐标轴也有合理最小量程），再生成整齐刻度。
  const maxLag = Math.max(1000, ...allLags);
  const lagTicks = axisTicks(maxLag, 4);
  const niceMax = lagTicks[lagTicks.length - 1]!;
  for (const t of lagTicks) {
    const y = bottom - (t / niceMax) * (bottom - top);
    parts.push(`<line x1="${lx0}" y1="${y}" x2="${lx1}" y2="${y}" stroke="${PALETTE.grid}" stroke-width="1"/>`);
    parts.push(`<text x="${lx0 - 8}" y="${y + 4}" text-anchor="end" font-size="12" fill="${PALETTE.gray}">${fmtTick(t)}</text>`);
  }
  parts.push(`<line x1="${lx0}" y1="${top}" x2="${lx0}" y2="${bottom}" stroke="${PALETTE.dark}" stroke-width="1.5"/>`);
  parts.push(`<line x1="${lx0}" y1="${bottom}" x2="${lx1}" y2="${bottom}" stroke="${PALETTE.dark}" stroke-width="1.5"/>`);

  // 每组槽宽 groupSlot，组内并排放置两根柱：左柱 b1x 为第 1 次翻转滞后（橙），右柱 b2x 为第 2 次翻转滞后（蓝）。
  const groupSlot = (lx1 - lx0) / Math.max(1, s6Groups.length);
  s6Groups.forEach((g, gi) => {
    const cx = lx0 + groupSlot * (gi + 0.5);
    const list = pickRows(rows, g, 'S6');
    // 均值统计时把 -1 哨兵映射为 0 代入，同时单独统计每次翻转的未翻转局数 noFlip1/noFlip2。
    const m1 = meanAndStd(list.map((r) => (r.phaseFlipLag1Ticks >= 0 ? r.phaseFlipLag1Ticks : 0)));
    const m2 = meanAndStd(list.map((r) => (r.phaseFlipLag2Ticks >= 0 ? r.phaseFlipLag2Ticks : 0)));
    const noFlip1 = list.filter((r) => r.phaseFlipLag1Ticks === -1).length;
    const noFlip2 = list.filter((r) => r.phaseFlipLag2Ticks === -1).length;
    const bw = Math.min(42, groupSlot * 0.3);
    const b1x = cx - bw - 3, b2x = cx + 3;
    // 当某次滞后的全部种子都是 -1 时，画 4px 高的半透明灰柱并在上方显式写 '-1'，直观区别于“很小的正滞后”；
    // 若有部分种子翻转，则画正常比例高度的彩色柱并标均值整数。
    const h1 = noFlip1 === list.length ? 4 : (m1.mean / niceMax) * (bottom - top);
    const h2 = noFlip2 === list.length ? 4 : (m2.mean / niceMax) * (bottom - top);
    parts.push(`<rect x="${b1x}" y="${bottom - h1}" width="${bw}" height="${h1}" fill="${noFlip1 === list.length ? PALETTE.gray : PALETTE.fast}" ${noFlip1 === list.length ? 'fill-opacity="0.35"' : ''}/>`);
    parts.push(`<rect x="${b2x}" y="${bottom - h2}" width="${bw}" height="${h2}" fill="${noFlip2 === list.length ? PALETTE.gray : PALETTE.slow}" ${noFlip2 === list.length ? 'fill-opacity="0.35"' : ''}/>`);
    const label1 = noFlip1 === list.length ? '-1' : m1.mean.toFixed(0);
    const label2 = noFlip2 === list.length ? '-1' : m2.mean.toFixed(0);
    parts.push(`<text x="${b1x + bw / 2}" y="${bottom - h1 - 7}" text-anchor="middle" font-size="12" font-weight="bold" fill="${noFlip1 === list.length ? PALETTE.gray : PALETTE.fast}">${label1}</text>`);
    parts.push(`<text x="${b2x + bw / 2}" y="${bottom - h2 - 7}" text-anchor="middle" font-size="12" font-weight="bold" fill="${noFlip2 === list.length ? PALETTE.gray : PALETTE.slow}">${label2}</text>`);
    // 横轴下方先写组简称；若存在全部未翻转的滞后，再在其下 44px 处补一行灰字说明“单次/两次均未翻转”。
    parts.push(`<text x="${cx}" y="${bottom + 24}" text-anchor="middle" font-size="14" font-weight="bold" fill="${PALETTE.dark}">${escapeXml(shortGroupLabel(g))}</text>`);
    if (noFlip1 === list.length || noFlip2 === list.length) {
      parts.push(`<text x="${cx}" y="${bottom + 44}" text-anchor="middle" font-size="11" fill="${PALETTE.gray}">${noFlip1 === list.length && noFlip2 === list.length ? '两次均未翻转' : '单次未翻转'}</text>`);
    }
  });
  // 左子图内部图例（y=118 位于绘图区顶部上方）：橙色滞后1、蓝色滞后2、35% 不透明度的灰柱代表 -1 永不翻转。
  parts.push(`<rect x="112" y="118" width="12" height="12" fill="${PALETTE.fast}"/>`);
  parts.push(`<text x="128" y="129" font-size="11" fill="${PALETTE.dark}">滞后1 (5000→FAST)</text>`);
  parts.push(`<rect x="235" y="118" width="12" height="12" fill="${PALETTE.slow}"/>`);
  parts.push(`<text x="251" y="129" font-size="11" fill="${PALETTE.dark}">滞后2 (12000→SLOW)</text>`);
  parts.push(`<rect x="362" y="118" width="12" height="12" fill="${PALETTE.gray}" fill-opacity="0.35"/>`);
  parts.push(`<text x="378" y="129" font-size="11" fill="${PALETTE.dark}">灰柱 -1 = 永不翻转</text>`);

  // 右子图：S4（无则 S2）slabPagesRecycled 与 blocksFreedCount 双折线/双指标柱
  // 右子图场景回退链：优先整片腾空场景 S4（要求 G4/A3/A5 任一存在），缺失则回退 S2、S5；只保留该场景有数据的组。
  const rScene = ['S4', 'S2', 'S5'].find((s) => ['G4_OURS', 'A3_NO_ANCHOR', 'A5_NO_COMPACT'].some((g) => pickRows(rows, g, s).length)) ?? 'S4';
  const rGroups = ['G1_FF', 'G3_FQ', 'G6_SITE_ONLY', 'G4_OURS', 'A3_NO_ANCHOR', 'A5_NO_COMPACT'].filter((g) => pickRows(rows, g, rScene).length > 0);
  parts.push(`<text x="930" y="98" text-anchor="middle" font-size="16" font-weight="bold" fill="${PALETTE.dark}">B. ${rScene} Slab 整片腾空周转 vs 释放块数</text>`);
  // 右子图横向范围 x∈[725,1165]，纵向复用左图的 top/bottom 保持两幅子图基线对齐；标题动态显示实际选中的 rScene。
  const rx0 = 725, rx1 = 1165;
  // rVals 为各组 Slab 整片腾空次数均值（绿柱、左轴），fVals 为正常释放块数均值（青折线、右轴），二者量纲量级不同故分开设轴。
  const rVals = rGroups.map((g) => meanAndStd(pickRows(rows, g, rScene).map((r) => r.slabPagesRecycled)).mean);
  const fVals = rGroups.map((g) => meanAndStd(pickRows(rows, g, rScene).map((r) => r.blocksFreedCount)).mean);
  // 两个轴各自独立归一化分母（均设最小值 1 防空除）：maxR 管绿柱左轴，maxF 管青线右轴。
  const maxR = Math.max(1, ...rVals);
  const maxF = Math.max(1, ...fVals);
  // 画 5 条等距水平网格线（i=0..4 对应 0%、25%、50%、75%、100% 高度）：左侧标绿色左轴刻度，右侧标青色右轴刻度。
  for (let i = 0; i <= 4; i += 1) {
    const y = bottom - (i / 4) * (bottom - top);
    parts.push(`<line x1="${rx0}" y1="${y}" x2="${rx1}" y2="${y}" stroke="${PALETTE.grid}" stroke-width="1"/>`);
    parts.push(`<text x="${rx0 - 8}" y="${y + 4}" text-anchor="end" font-size="12" fill="${PALETTE.normal}">${fmtTick((maxR * i) / 4)}</text>`);
    parts.push(`<text x="${rx1 + 6}" y="${y + 4}" text-anchor="start" font-size="12" fill="${PALETTE.accent}">${fmtTick((maxF * i) / 4)}</text>`);
  }
  // 三条边框轴线的颜色与对应数据序列保持一致（左轴绿、右轴青、底轴深灰），读者一眼可辨读数归属。
  parts.push(`<line x1="${rx0}" y1="${top}" x2="${rx0}" y2="${bottom}" stroke="${PALETTE.normal}" stroke-width="1.5"/>`);
  parts.push(`<line x1="${rx1}" y1="${top}" x2="${rx1}" y2="${bottom}" stroke="${PALETTE.accent}" stroke-width="1.5"/>`);
  parts.push(`<line x1="${rx0}" y1="${bottom}" x2="${rx1}" y2="${bottom}" stroke="${PALETTE.dark}" stroke-width="1.5"/>`);

  // 绿柱：居中画在各组槽位中心 cx，高度按左轴 maxR 比例计算，下方标组简称。
  const rSlot = (rx1 - rx0) / Math.max(1, rGroups.length);
  const rw = Math.min(34, rSlot * 0.42);
  rGroups.forEach((g, i) => {
    const cx = rx0 + rSlot * (i + 0.5);
    const h = (rVals[i]! / maxR) * (bottom - top);
    parts.push(`<rect x="${cx - rw / 2}" y="${bottom - h}" width="${rw}" height="${Math.max(0, h)}" fill="${PALETTE.normal}" fill-opacity="0.85"/>`);
    parts.push(`<text x="${cx}" y="${bottom + 24}" text-anchor="middle" font-size="13" font-weight="bold" fill="${PALETTE.dark}">${escapeXml(shortGroupLabel(g))}</text>`);
  });
  // 青色释放块数折线：与绿柱共用组中心 x 坐标便于逐组对照，y 按右轴 maxF 独立映射，再画连线与圆点标记。
  const fPts: Array<[number, number]> = rGroups.map((_, i) => {
    const cx = rx0 + rSlot * (i + 0.5);
    const y = bottom - (fVals[i]! / maxF) * (bottom - top);
    return [cx, y];
  });
  if (fPts.length > 1) {
    parts.push(`<polyline points="${fPts.map((p) => `${p[0]},${p[1]}`).join(' ')}" fill="none" stroke="${PALETTE.accent}" stroke-width="2.5"/>`);
  }
  for (const [x, y] of fPts) {
    parts.push(`<circle cx="${x}" cy="${y}" r="4.5" fill="#FFFFFF" stroke="${PALETTE.accent}" stroke-width="2.5"/>`);
  }

  // 右子图图例（y≈613）：绿柱样例对应左轴腾空次数，青线段样例对应右轴释放块数。
  parts.push(`<rect x="725" y="606" width="14" height="14" fill="${PALETTE.normal}"/>`);
  parts.push(`<text x="744" y="618" font-size="12" fill="${PALETTE.dark}">绿柱（左轴）：Slab 整片腾空次数</text>`);
  parts.push(`<line x1="945" y1="613" x2="975" y2="613" stroke="${PALETTE.accent}" stroke-width="2.5"/>`);
  parts.push(`<text x="982" y="618" font-size="12" fill="${PALETTE.dark}">青线（右轴）：释放块数</text>`);
  // 底部三行说明：A 图两柱颜色与相位时刻对应关系及 A1 预期、B 图回退逻辑与观测目标、矢量格式与色板说明。
  parts.push(`<text x="620" y="656" text-anchor="middle" font-size="13" fill="${PALETTE.gray}">A 组内顺序：橙色为第 1 次翻转 (5000→FAST)，蓝色为第 2 次翻转 (12000→SLOW)；A1 关闭在线画像后 S6 预期不翻转</text>`);
  parts.push(`<text x="620" y="680" text-anchor="middle" font-size="13" fill="${PALETTE.gray}">B 组展示 S4（若未跑则回退 S2/S5）下在线学习 / 聚簇 / 整理机制对整片腾空周转与正常释放吞吐的共同作用</text>`);
  parts.push(`<text x="620" y="704" text-anchor="middle" font-size="13" fill="${PALETTE.gray}">纯矢量 SVG，可直接插入 PPT；配色：#FF6B4A / #10B981 / #3B82F6 / #38BDF8</text>`);
  parts.push('</svg>');
  return parts.join('\n') + '\n';
}
