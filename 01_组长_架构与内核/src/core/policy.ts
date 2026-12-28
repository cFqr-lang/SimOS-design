/**
 * 轻量寿命画像和路由策略。
 *
 * 该实现只接收已经发生的 ALLOC/FREE 事件，不读取计划释放时间或场景提示。
 * 32 个样本的固定窗口让策略可以遗忘旧阶段，避免无限累加导致相位切换后
 * 永远无法重新学习。该类不依赖 DOM，可以在 Electron 和 Node 无头模式共用。
 */
import type { IPolicyEngine, KernelAllocRequest, LifecycleEstimate, LifeClass, MonitorEvent } from './types';

interface Profile {
  samples: LifeClass[];
  active: Map<number, number>;
  totalLifetimeClosed: number;
}

export class LifecyclePolicy implements IPolicyEngine {
  private readonly profiles = new Map<string, Profile>();
  private readonly enableOnlineProfile: boolean;

  constructor(enableOnlineProfile = true) {
    // 策略只保存开关，所有样本仍来自事件流。
    this.enableOnlineProfile = enableOnlineProfile;
  }

  getEstimateForContext(allocSiteId: string, isShared: boolean, isKernelOwned: boolean, _tick: number): LifecycleEstimate {
    // 内核缓冲走固定中性标签，不进入业务寿命学习。
    if (isKernelOwned) {
      return { lifeClass: 'NORMAL', confidencePermille: 1000, effectiveSamples: 0, behaviorTag: 'KERNEL_BUFFER' };
    }

    // contextKey 只包含所有权类型和静态站点，不拼行为提示或未来字段。
    const key = (isShared ? 'S' : 'U') + '|' + allocSiteId;
    const profile = this.profiles.get(key);
    if (!profile || !this.enableOnlineProfile || profile.samples.length === 0) {
      return { lifeClass: 'UNKNOWN', confidencePermille: 0, effectiveSamples: 0, behaviorTag: 'BT_UNKNOWN' };
    }

    // 只统计已经释放的三档样本，UNKNOWN 不会伪造寿命证据。
    const counts = { FAST: 0, NORMAL: 0, SLOW: 0 };
    for (const sample of profile.samples) {
      if (sample !== 'UNKNOWN') counts[sample] += 1;
    }

    const ordered: Array<[LifeClass, number]> = [
      ['FAST', counts.FAST],
      ['NORMAL', counts.NORMAL],
      ['SLOW', counts.SLOW],
    ];
    ordered.sort((left, right) => right[1] - left[1]);
    const first = ordered[0];
    if (!first) return { lifeClass: 'UNKNOWN', confidencePermille: 0, effectiveSamples: 0, behaviorTag: 'BT_UNKNOWN' };
    const [lifeClass, count] = first;
    return {
      lifeClass,
      confidencePermille: Math.floor((count * 1000) / profile.samples.length),
      effectiveSamples: profile.samples.length,
      behaviorTag: 'BT_LEARNED',
    };
  }

  onKernelEvent(event: MonitorEvent): void {
    // 只有 FREE 事件结束在途样本，ALLOC 由 recordAllocation 单独登记。
    if (!this.enableOnlineProfile || event.type === 'ALLOC' || event.type !== 'FREE' || event.blockId === undefined) {
      return;
    }

    const active = this.findProfileByBlock(event.blockId);
    if (!active) return;
    const lifetime = Math.max(0, event.tick - active.allocTick);
    const sample: LifeClass = lifetime < 200 ? 'FAST' : lifetime < 2000 ? 'NORMAL' : 'SLOW';
    const profile = active.profile;
    if (profile.samples.length === 32) profile.samples.shift();
    profile.samples.push(sample);
    profile.active.delete(event.blockId);
    profile.totalLifetimeClosed += lifetime;
  }

  recordAllocation(event: MonitorEvent): void {
    // blockId 到 allocTick 的映射用于 O(1) 计算已发生的真实寿命。
    if (event.type !== 'ALLOC' || event.blockId === undefined || !event.allocSiteId) return;
    const key = (event.isShared ? 'S' : 'U') + '|' + event.allocSiteId;
    const profile = this.profiles.get(key) ?? { samples: [], active: new Map(), totalLifetimeClosed: 0 };
    profile.active.set(event.blockId, event.tick);
    this.profiles.set(key, profile);
  }

  getProfileStats(): { trackedContexts: number; totalLifetimeClosed: number } {
    let total = 0;
    for (const profile of this.profiles.values()) total += profile.totalLifetimeClosed;
    return { trackedContexts: this.profiles.size, totalLifetimeClosed: total };
  }

  private findProfileByBlock(blockId: number): { profile: Profile; allocTick: number } | undefined {
    // 当前基线按 profile 扫描，后续可替换为独立 blockIndex 而不改接口。
    for (const profile of this.profiles.values()) {
      const allocTick = profile.active.get(blockId);
      if (allocTick !== undefined) return { profile, allocTick };
    }
    return undefined;
  }

  decide(req: KernelAllocRequest): LifecycleEstimate {
    return this.getEstimateForContext(req.allocSiteId, req.isShared, req.isKernelOwned, req.tick);
  }
}
