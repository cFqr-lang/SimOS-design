/** 三分类先验收缩、超龄两桶共享退避与寿命档推断纯函数（设计 §5.3.2、§5.3.3）。 */
// 仅导入类型定义：推断器是纯函数模块，不持有可变状态、不直接监听事件。
import type { BehaviorTag, LifecycleEstimate, LifeClass } from '../../../../01_组长_架构与内核/src/core/types';

// 滑窗固定 32 个槽位：足够平滑短期波动又能在一个业务相位切换后快速淘汰旧分布。
export const WINDOW_N = 32;
// 狄利克雷先验伪样本强度 ALPHA=8：相当于在真实观测之外预先放入 8 个按行为先验分布分配的虚拟样本，
// 使样本很少时后验概率仍被拉向行为先验（收缩），样本增多后观测权重自然压过先验。
export const ALPHA = 8;
// 寿命分档上界阈值：<=200 tick 释放算短寿命 FAST；200<life<2000 算普通寿命 NORMAL；>=2000 算长寿命 SLOW。
// 2000 也是“在途超龄右删失证据”计入长寿命桶的年龄分界线（1.5~3 个寿命周期处估计右删失概率的思想）。
export const FAST_LIFE_MAX_TICKS = 200;
export const SLOW_LIFE_MIN_TICKS = 2000;

// 行为先验三元组：三个分量之和恒为 1000（千分比），代表在尚无真实释放样本时该类行为的预期寿命分布。
export interface PriorTriple {
  priorFast: number;
  priorNormal: number;
  priorSlow: number;
}

// 七类行为标签对应的先验分布表（§5.3.2）：例如磁盘 IO 密集短事务偏向短命（620‰），内核守护与长寿服务偏向慢命。
export const BEHAVIOR_PRIORS: Record<BehaviorTag, PriorTriple> = {
  BT_IO_HEAVY_TRANSIENT: { priorFast: 620, priorNormal: 280, priorSlow: 100 },
  BT_BATCH_STREAM: { priorFast: 380, priorNormal: 500, priorSlow: 120 },
  BT_SESSION_WORKER: { priorFast: 420, priorNormal: 480, priorSlow: 100 },
  BT_NET_SERVER: { priorFast: 380, priorNormal: 320, priorSlow: 300 },
  BT_CPU_SUSTAINED: { priorFast: 120, priorNormal: 430, priorSlow: 450 },
  BT_KERNEL_DAEMON: { priorFast: 30, priorNormal: 120, priorSlow: 850 },
  // BT_UNKNOWN 均匀分布（333/334/333），不偏向任何寿命区，把最终路由交给中性分与置信度收缩。
  BT_UNKNOWN: { priorFast: 333, priorNormal: 334, priorSlow: 333 },
};

// 推断器输入：全部由已发生的滑窗观测与当前在途年龄统计构成，绝不包含任何未来释放时刻或场景提示字段。
export interface InferEvidenceInput {
  // 滑窗内三类自然释放样本计数。
  fastCount: number;
  normalCount: number;
  slowCount: number;
  // 滑窗当前实际样本数（0..32），用于计算超龄证据退避额度 overdueCap。
  windowSamples: number;
  // 在途超龄中档原始计数（200 < age < 2000）。
  overdueMidRaw: number;
  // 在途超龄长档原始计数（age >= 2000）。
  overdueLongRaw: number;
  // 进程行为标签，用于选取先验与冷启动试探方向。
  behaviorTag: BehaviorTag;
  // 在线寿命画像开关（A1 消融组关闭后不使用滑窗与超龄证据）。
  onlineProfile: boolean;
}

// 证据权重计算结果：除了输出给外层的权重，内部也据此合成后验伪计数 nFast/nNormal/nSlow 与有效样本总量 effTotal。
export interface EvidenceWeights {
  overdueCap: number;
  longOverdueWeight: number;
  midOverdueWeight: number;
  nFast: number;
  nNormal: number;
  nSlow: number;
  effTotal: number;
}

export function computeEvidenceWeights(input: InferEvidenceInput): EvidenceWeights {
  // 超龄证据上限退避公式：overdueCap = max(0, 16 - floor(windowSamples/2))。
  // 为什么退避：冷启动时闭环样本为 0，如果放任大量尚未到期的在途块无限计入长寿命桶，会造成“老块压制一切”的冷启动偏置；
  // 随着真实自然释放样本逐渐填满滑窗，超龄证据权重逐步退避归零，把判断权完整交还给已闭环的真实观测。
  const overdueCap = Math.max(0, 16 - Math.floor(input.windowSamples / 2));
  if (!input.onlineProfile) {
    // 在线画像关闭（A1）时所有来自寿命统计的证据归零（effTotal=0），后验完全退化为纯行为先验收缩结果。
    return { overdueCap, longOverdueWeight: 0, midOverdueWeight: 0, nFast: 0, nNormal: 0, nSlow: 0, effTotal: 0 };
  }
  // 长寿命超龄块（存活已 >=2000 tick）按 1:1 权重优先占用共享额度 overdueCap，因为它们成为长寿的证据最强。
  const longOverdueWeight = Math.min(overdueCap, Math.max(0, input.overdueLongRaw));
  // 中等超龄块（200 < age < 2000，属于右删失观测——只知其未死不知其还能活多久）按每 2 个折 1 个半权折算，
  // 并且只能使用 longOverdueWeight 用剩下的额度（两者共享同一份 overdueCap，而非各自各拿一份 16）。
  const midOverdueWeight = Math.min(
    overdueCap - longOverdueWeight,
    Math.floor(Math.max(0, input.overdueMidRaw) / 2),
  );
  // 闭环滑窗计数原样保留；中档超龄半权计入 NORMAL 桶、长档超龄计入 SLOW 桶（短寿桶不加超龄，因为活得久的块本就不该算快死）。
  const nFast = input.fastCount;
  const nNormal = input.normalCount + midOverdueWeight;
  const nSlow = input.slowCount + longOverdueWeight;
  return {
    overdueCap, longOverdueWeight, midOverdueWeight, nFast, nNormal, nSlow,
    effTotal: nFast + nNormal + nSlow,
  };
}

export function classifyLifeClass(
  effTotal: number, pFastPermille: number, pNormalPermille: number, pSlowPermille: number,
  behaviorTag: BehaviorTag,
): LifeClass {
  /*
   * behaviorTag 的作用边界（A2 消融口径）：
   * 1. 行为先验主要服务冷启动与 Dirichlet 先验收缩，在 inferLifecycle() 中通过
   *    ALPHA=8 的虚拟样本把早期后验概率温和拉向对应行为方向；
   * 2. effTotal<6 时没有足够在线证据，才使用 behaviorTag 做 FAST/SLOW/UNKNOWN
   *    的冷启动试探；
   * 3. effTotal>=6 后分类只依据概率阈值与相对大小，不再直接读取 behaviorTag。
   *    此时观察样本会逐步稀释 ALPHA 先验，因此 A2 在长窗口稳态下与 G4 接近是
   *    设计结果，不代表 enable_behavior_trace 没有接线。
   */
  if (effTotal >= 6) {
    // 有效样本达到 6 个后启用后验概率阈值分类，且要求该档既是最大概率又越过最低置信门槛（600‰ 附近）：
    // FAST 要求 >=560、SLOW 要求 >=520、NORMAL 要求 >=450，避免分布接近均匀时强行贴标签。
    if (pFastPermille >= 560 && pFastPermille >= pNormalPermille && pFastPermille >= pSlowPermille) return 'FAST';
    if (pSlowPermille >= 520 && pSlowPermille >= pFastPermille && pSlowPermille >= pNormalPermille) return 'SLOW';
    if (pNormalPermille >= 450 && pNormalPermille >= pFastPermille && pNormalPermille >= pSlowPermille) return 'NORMAL';
    // 放宽兜底：若短寿概率 >=500 且严格领先其它两类也判 FAST（其它两类已在上面判过，此处只需 >=500 且并列最大）。
    if (pFastPermille >= 500 && pFastPermille >= pNormalPermille && pFastPermille >= pSlowPermille) return 'FAST';
    // 三类概率都不够突出时返回 UNKNOWN，让上层路由走中性普通区而不是盲目猜边。
    return 'UNKNOWN';
  }
  // 冷启动样本不足 6 个时的行为试探降级链：只对方向极强的两类行为直接试探进快区/慢区，
  // 其余一律 UNKNOWN（进入中性普通区保守观察），避免冷启动早期小样本误判污染快/慢区纯度。
  if (behaviorTag === 'BT_IO_HEAVY_TRANSIENT') return 'FAST';
  if (behaviorTag === 'BT_KERNEL_DAEMON') return 'SLOW';
  return 'UNKNOWN';
}

export function inferLifecycle(input: InferEvidenceInput): LifecycleEstimate {
  // 取行为先验；未知标签兜底用均匀先验 BT_UNKNOWN，防字典查表返回 undefined。
  const prior = BEHAVIOR_PRIORS[input.behaviorTag] ?? BEHAVIOR_PRIORS.BT_UNKNOWN;
  const weights = computeEvidenceWeights(input);
  const { effTotal } = weights;
  const denom = effTotal + ALPHA;
  // 后验均值（Dirichlet 共轭先验收缩公式）：p_i = (n_i + ALPHA * prior_i) / (effTotal + ALPHA)。
  // 物理含义：用 ALPHA=8 个虚拟先验样本把真实观测分布往行为先验方向收缩，样本越少收缩越强。
  const pFastPermille = Math.floor((weights.nFast * 1000 + ALPHA * prior.priorFast) / denom);
  const pNormalPermille = Math.floor((weights.nNormal * 1000 + ALPHA * prior.priorNormal) / denom);
  // 第三项用 1000 减去前两项整数地板值：保证三项严格相加等于 1000，消除分别向下取整造成的千分比舍入缺口（如 998 或 1002）。
  const pSlowPermille = 1000 - pFastPermille - pNormalPermille;
  // 观测置信度 confObs = effTotal/(effTotal+ALPHA)：代表“后验分布中有多少比例来自真实观测而非先验猜测”。
  const confObs = Math.floor((effTotal * 1000) / denom);
  // 对外置信度取 max(confObs, 先验保底置信度) 并封顶 950：已知行为先验本身可信，至少给 300‰（未知标签只给 120‰），
  // 封顶 950‰ 则防止后续选区完全无视中性区压力调整与先验边界。
  const confidencePermille = Math.min(950, Math.max(confObs, input.behaviorTag === 'BT_UNKNOWN' ? 120 : 300));
  return {
    lifeClass: classifyLifeClass(effTotal, pFastPermille, pNormalPermille, pSlowPermille, input.behaviorTag),
    behaviorTag: input.behaviorTag,
    pFastPermille, pNormalPermille, pSlowPermille,
    confidencePermille,
    effectiveSamples: effTotal,
  };
}

// 面向对象包装类：方便依赖注入或按实例持有推断器，内部完全委托给无状态纯函数 inferLifecycle。
export class LifecycleInferencer {
  infer(input: InferEvidenceInput): LifecycleEstimate {
    return inferLifecycle(input);
  }
}
