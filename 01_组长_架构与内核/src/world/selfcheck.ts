/**
 * 跨机器一致性自检（设计 §8.4）：
 * 固定 3 个种子（99, 100, 101）标准负载 S1 / G4_OURS / K=3 / 8 核 / RR / 后台守护开启，各跑 10000 tick。
 * 每跑 200 tick 回调一次进度并让出一次主线程（setTimeout 0），避免桌面 UI 进度条卡死。
 * 严禁使用 Date.now / performance.now / Math.random。
 */
import { Kernel } from '../core/kernel';
import { computeKernelFingerprint } from './batch_entry';

// 自检固定跑 3 个指定种子，顺序固定以保证输出恒为同样的 3 行次序。
export const SELFcheck_SEEDS = [99, 100, 101] as const;
// 每个种子推进 10000 个模拟 tick。
export const SELFcheck_TICKS = 10000;
// 每次连续推进 200 tick 为一个分片，便于分批汇报进度并让出事件循环。
export const SELFcheck_CHUNK = 200;

// 同时提供全大写别名，方便不同调用方按习惯引用。
export const SELFCHECK_SEEDS = SELFcheck_SEEDS;
export const SELFCHECK_TICKS = SELFcheck_TICKS;
export const SELFCHECK_CHUNK = SELFcheck_CHUNK;

export function formatSelfcheckLine(seed: number, fingerprint: string): string {
  // 单行格式严格固定为 seed=<十进制种子> fingerprint=<16位十六进制>，供 CLI stdout 与测试逐字符比对。
  return `seed=${seed} fingerprint=${fingerprint}`;
}

export async function computeSelfcheckLines(
  onProgress?: (completedTicks: number, totalTicks: number) => void,
): Promise<string[]> {
  // 进度条分母为 3 个种子合计 tick 数（30000），累计已完成 tick 数从 0 开始。
  const totalTicks = SELFcheck_TICKS * SELFcheck_SEEDS.length;
  let completedTicks = 0;
  // 可选进度回调：开场先汇报 0 进度；未传回调时可选链调用为空操作。
  onProgress?.(0, totalTicks);

  const lines: string[] = [];
  for (const seed of SELFcheck_SEEDS) {
    // 每个种子新建完全独立的 Kernel 实例，杜绝跨种子残留状态影响指纹。
    const kernel = new Kernel({
      rootSeed: seed,
      cpuCount: 8,
      schedulerAlgorithm: 'RR',
      kConfig: 3,
      policyGroup: 'G4_OURS',
      scenarioId: 'S1',
      backgroundDaemons: true,
    });
    // 按 200 tick 小片推进直到满 10000 tick（10000 恰能被 200 整除，跑满 50 片）。
    for (let done = 0; done < SELFcheck_TICKS; done += SELFcheck_CHUNK) {
      kernel.step(SELFcheck_CHUNK);
      completedTicks += SELFcheck_CHUNK;
      onProgress?.(completedTicks, totalTicks);
      // 通过 0ms 宏任务定时器让出 JS 主线程，让桌面 UI 有机会重绘进度条；只让出事件循环、不读取时钟，不干扰模拟确定性。
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    }
    // 跑满后采集内存与画像摘要计算 16 位指纹并格式化为自检行。
    lines.push(formatSelfcheckLine(seed, computeKernelFingerprint(kernel)));
  }
  return lines;
}
