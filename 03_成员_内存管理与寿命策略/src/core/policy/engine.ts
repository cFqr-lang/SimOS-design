/** 策略门面引擎：统一接收 MonitorEvent，组合行为标签、在线寿命画像与唯一选区函数。 */
// 策略门面引擎只通过公共类型契约 IPolicyEngine 暴露能力，内部组合行为追踪、画像库与选区路由三个模块。
import type {
  AllocDecision, BehaviorTag, GlobalPressureView, IPolicyEngine, KernelAllocRequest,
  LifecycleEstimate, MonitorEvent, PolicySwitches, TickPolicyAdvice, ZoneConfig, ZoneSummary,
} from '../../../../01_组长_架构与内核/src/core/types';
import type { PolicyGroupId } from './preset_types';
import { getPolicyPreset, getZonePresets } from './presets';
import { LifecycleMonitor } from './lifecycle_monitor';
import type { ObservedProcessProfile } from './lifecycle_monitor';
import { buildContextKey, ProfileStore } from './profile_store';
import { fallbackZoneFor, selectZone } from './router';

// 单个上下文的调试诊断视图：把滑窗计数、累计自然闭环数、行为标签与寿命推断结果拼在一起供 UI 表格与测试核对。
export interface ContextDebugInfo {
  allocSiteId: string;
  contextKey: string;
  // 当前 32 槽滑窗内有效样本数与历史累计自然闭环总次数（后者只展示不进公式）。
  windowSamples: number;
  totalLifetimeClosed: number;
  // 滑窗内快/中/慢三类样本计数。
  fastCount: number;
  normalCount: number;
  slowCount: number;
  // 行为标签与由它先验收缩得到的寿命后验估计对象。
  behaviorTag: BehaviorTag;
  estimate: LifecycleEstimate;
  // 参考进程最近窗口的磁盘与网络阻塞千分比，方便调试时核对为什么被判成该行为标签。
  diskIoBlockedPermille: number;
  netBlockedPermille: number;
}

// 构造参数支持完整选项对象或一个布尔值（兼容旧测试直接 new PolicyEngine(false) 关闭在线画像的写法）。
export interface PolicyEngineOptions {
  switches?: Partial<PolicySwitches>;
  kConfig?: 2 | 3 | 5;
  groupId?: string;
}

export class PolicyEngine implements IPolicyEngine {
  private readonly switches: PolicySwitches;
  private readonly groupId: string;
  private readonly kConfig: 2 | 3 | 5;
  private readonly zoneConfigs: ZoneConfig[];
  // 进程行为追踪器（管 BT_* 标签与进程画像）与上下文画像库（管 32 槽滑窗与在途超龄表）分工独立。
  private readonly monitor = new LifecycleMonitor();
  private readonly store: ProfileStore;
  private lastTick = 0;
  // 上次给出后台整理建议的时刻，初始 0 使开局前 200 tick 处于冷却期，避免冷启动还没分配几块就开始整理。
  private lastCompactTick = 0;
  // 缓存最近一次 decide 看到的区摘要与全局压力：onTick 发生在两次分配之间时可基于最新已知压力做建议。
  private lastZones: ZoneSummary[] = [];
  private lastPressure: GlobalPressureView | null = null;
  // 按上下文键缓存最近推断结果，供诊断接口读取（避免重复推断时序差异）。
  private readonly lastEstimates = new Map<string, LifecycleEstimate>();

  constructor(options?: PolicyEngineOptions | boolean) {
    if (typeof options === 'boolean') {
      // 兼容旧构造签名：以主方案 G4 为基准，仅用布尔参数覆盖在线画像开关（默认 K=3）。
      const base = getPolicyPreset('G4_OURS');
      this.groupId = base.groupId;
      this.switches = { ...base.switches, enable_online_profile: options };
      this.kConfig = 3;
    } else {
      // 新构造签名：先取策略组预设真值表开关，再用外部 partial switches 覆盖，保证单变量消融的其余开关来自真值表。
      const groupId = options?.groupId ?? 'G4_OURS';
      const base = getPolicyPreset(groupId);
      this.groupId = groupId;
      this.switches = { ...base.switches, ...(options?.switches ?? {}) };
      // K 粒度优先取显式 kConfig；其次识别 G4_K2 / G4_K5 粒度别名；默认 K=3。
      this.kConfig = options?.kConfig ?? (groupId === 'G4_K2' ? 2 : groupId === 'G4_K5' ? 5 : 3);
    }
    this.zoneConfigs = getZonePresets(this.kConfig);
    this.store = new ProfileStore(this.switches.enable_online_profile);
  }

  getSwitches(): PolicySwitches {
    // 返回浅拷贝防止外部直接改写内部开关而漏掉 setOnlineProfile 同步。
    return { ...this.switches };
  }

  setSwitches(partial: Partial<PolicySwitches>): void {
    Object.assign(this.switches, partial);
    // 同步更新画像库的在线学习开关：保证运行中切 A1 开关时画像库即时停止写入滑窗。
    this.store.setOnlineProfile(this.switches.enable_online_profile);
  }

  updateSwitches(partial: Partial<PolicySwitches>): void {
    this.setSwitches(partial);
  }

  getZonesConfig(): ZoneConfig[] {
    return this.zoneConfigs.map((zone) => ({ ...zone }));
  }

  getGroupId(): string {
    return this.groupId;
  }

  getPolicyGroupId(): PolicyGroupId | string {
    return this.groupId;
  }

  onKernelEvent(ev: MonitorEvent): void {
    // 事件统一分发给行为追踪器与画像库（各自按白名单过滤），并推进引擎内部单调时钟。
    const eventTick = ev.type === 'FREE' ? ev.freeTick : ev.tick;
    this.monitor.onEvent(ev);
    this.store.onEvent(ev);
    if (eventTick > this.lastTick) this.lastTick = eventTick;
  }

  onTick(tick: number): TickPolicyAdvice {
    this.lastTick = tick;
    this.monitor.onTick(tick);
    const advice: TickPolicyAdvice = { suggestCompact: false, targetZone: 'ALL', maxReclaimPages: 16 };
    // 三道前置闸门任一不过即返回不建议：① 经典全局放置基线（G1/G2/C1/C2/C3）本身关合并腾空；
    // ② compaction 开关关闭（如 A5）；③ 距上次建议不足 200 tick 冷却期。
    // 新增 C 组也走同一基线闸门，避免外部运行中打开开关后，界面建议了 GLOBAL 算法不做的后台整理。
    const isBaseline = this.groupId === 'G1_FF' || this.groupId === 'G2_BF' || this.groupId === 'G1' || this.groupId === 'G2'
      || this.groupId.startsWith('C1_') || this.groupId.startsWith('C2_') || this.groupId.startsWith('C3_');
    if (isBaseline || !this.switches.enable_compaction || tick - this.lastCompactTick < 200) return advice;

    // 非紧急整理触发条件 A（半满滞留驱动）：挑出非共享 Slab 半满页占比超过 30%（retainedPermille>300）的最差区。
    // 非紧急后台整理比缺片紧急救急触发阈值（>400 或 OOM 时触发）更积极，因为只有碎片已经明显堆积才值得后台花 CPU 腾页。
    let worstZone: ZoneSummary | undefined;
    for (const zone of this.lastZones) {
      if (zone.retainedPermille <= 300) continue;
      if (!worstZone || zone.retainedPermille > worstZone.retainedPermille) worstZone = zone;
    }
    // 触发条件 B（低水位驱动）：公共空闲池千分比 <150 或空闲片数 <128，且内存里确实已有占用块（防全空池误报），
    // 此时即使还没有特别差的半满区，也建议全局 ('ALL') 尝试整理腾出片源。
    const lowFreePool = this.lastPressure !== null
      && (this.lastPressure.freePoolPermille < 150 || this.lastPressure.freePoolFrames < 128)
      && (this.lastZones.length === 0 || this.lastZones.some((z) => z.ownedCount > 0 || z.slabPageCount > 0));
    if (!worstZone && !lowFreePool) return advice;

    // 只有真正决定给出建议时才刷新冷却起点 lastCompactTick；返回 maxReclaimPages 上限 16 与内存页预算对齐。
    this.lastCompactTick = tick;
    return {
      suggestCompact: true,
      targetZone: worstZone ? worstZone.zoneId : 'ALL',
      maxReclaimPages: 16,
    };
  }

  decide(req: KernelAllocRequest, zones: ZoneSummary[], pressure: GlobalPressureView): AllocDecision {
    // 缓存最新区摘要与压力供后续 onTick 使用，并推进行为监控器时钟保证超龄与年龄计算基于当前申请时刻。
    this.lastZones = zones;
    this.lastPressure = pressure;
    this.monitor.advanceClock(req.tick);
    if (req.tick > this.lastTick) this.lastTick = req.tick;

    const isStack = req.channel === 'KERNEL_STACK' || req.channel === 'USER_STACK';
    const isKernelBuffer = !isStack && (req.channel === 'KERNEL_BUFFER' || req.isKernelOwned);
    // 取行为标签（受 behavior_trace 开关控制）并结合站点画像库估寿命；始终只用 req.tick 当前时刻，绝不读未来计划字段。
    const behaviorTag = this.monitor.getBehaviorTag(req.pid, this.switches.enable_behavior_trace);
    const estimate = this.store.estimateContext(
      req.allocSiteId, req.isShared, behaviorTag, req.tick, this.switches.enable_online_profile,
    );
    const selection = selectZone(req, estimate, this.zoneConfigs, zones, pressure, this.switches);
    const targetSummary = zones.find((z) => z.zoneId === selection.targetZoneId);
    // 申请时主动请求合并腾空的标志 requestPageMerge：开启 compaction 且（公共池水位 <=120‰ 或目标区半满率 >500‰）时为真。
    // 这让内存层能区分“普通缺片才救急”与“高碎片压力下申请即顺带请求整理”的策略倾向。
    const requestPageMerge = this.switches.enable_compaction
      && (pressure.freePoolPermille <= 120 || (targetSummary?.retainedPermille ?? 0) > 500);

    // 栈与内核缓冲属于基础设施/内核缓存通道：不参与寿命推断归因，lifeClassUsed 固定占位为 UNKNOWN，
    // reasonCode 分别写 RC_STACK_INFRA 与 RC_KERNEL_CACHE，reasonText 明确说明由基础设施或内核规则管理。
    if (isStack) {
      return {
        targetZoneId: selection.targetZoneId,
        lifeClassUsed: 'UNKNOWN',
        reasonCode: 'RC_STACK_INFRA',
        reasonText: `栈通道申请（通道 ${req.channel}）遵循基础设施栈铁律，落入回退区 ${selection.targetZoneId}，不参与寿命选区。`,
        zoneScores: selection.zoneScores,
        requestPageMerge: false,
      };
    }
    if (isKernelBuffer) {
      return {
        targetZoneId: selection.targetZoneId,
        lifeClassUsed: 'UNKNOWN',
        reasonCode: 'RC_KERNEL_CACHE',
        reasonText: `内核自有缓冲申请落入回退区 ${selection.targetZoneId}，其生命周期由内核缓存与锚点回收规则管理。`,
        zoneScores: selection.zoneScores,
        requestPageMerge: false,
      };
    }

    // 业务请求：缓存本次推断结果并返回唯一寿命来源 lifeClassUsed（内存层后续选页/建页全部以此字段为准）。
    this.lastEstimates.set(buildContextKey(req.allocSiteId, req.isShared), estimate);
    return {
      targetZoneId: selection.targetZoneId,
      lifeClassUsed: estimate.lifeClass,
      reasonCode: selection.reasonCode,
      reasonText: `寿命推断为 ${estimate.lifeClass}（行为标签 ${estimate.behaviorTag}，有效样本 ${estimate.effectiveSamples}，置信度 ${estimate.confidencePermille}‰），路由至区域 ${selection.targetZoneId}。`,
      zoneScores: selection.zoneScores,
      requestPageMerge,
    };
  }

  getEstimateForPid(pid: number): LifecycleEstimate | null {
    if (!this.monitor.hasProcess(pid)) return null;
    // 用该 PID 最近一次分配所属的上下文作为代表画像（而非把全进程所有不同调用点混为一谈），
    // 未找到分配上下文时构造一个不存在的占位 allocSiteId 走纯先验估计。
    const behaviorTag = this.monitor.getBehaviorTag(pid, this.switches.enable_behavior_trace);
    const latest = this.store.getLatestContextForPid(pid);
    const allocSiteId = latest?.allocSiteId ?? `__pid_${pid}_none__`;
    const isShared = latest?.isShared ?? false;
    return this.store.estimateContext(allocSiteId, isShared, behaviorTag, this.lastTick, this.switches.enable_online_profile);
  }

  getEstimateForContext(
    allocSiteId: string, isShared: boolean, isKernelOwned: boolean, tick: number,
  ): LifecycleEstimate {
    if (isKernelOwned) {
      // 内核自有缓冲不走业务寿命学习：对外诊断固定展示 NORMAL 中性寿命、BT_UNKNOWN 标签与中性 100% 普通概率。
      return {
        lifeClass: 'NORMAL', behaviorTag: 'BT_UNKNOWN',
        pFastPermille: 0, pNormalPermille: 1000, pSlowPermille: 0,
        confidencePermille: 950, effectiveSamples: 0,
      };
    }
    this.monitor.advanceClock(tick);
    const stat = this.store.contexts.get(buildContextKey(allocSiteId, isShared));
    // 画像库只记了 lastPid，查该调用点最近一次使用者的行为标签作为先验来源；无历史记录则用 BT_UNKNOWN 均匀先验。
    const behaviorTag = stat && stat.lastPid > 0
      ? this.monitor.getBehaviorTag(stat.lastPid, this.switches.enable_behavior_trace)
      : 'BT_UNKNOWN';
    return this.store.estimateContext(allocSiteId, isShared, behaviorTag, tick, this.switches.enable_online_profile);
  }

  getProfileStats(): { trackedContexts: number; totalLifetimeClosed: number } {
    // 汇总所有上下文“已学习自然闭环累计次数”之和（仅展示用），与当前滑窗内有效样本数区分。
    let totalLifetimeClosed = 0;
    for (const stat of this.store.contexts.values()) totalLifetimeClosed += stat.totalLifetimeClosed;
    return { trackedContexts: this.store.contexts.size, totalLifetimeClosed };
  }

  getBehaviorTagForPid(pid: number): BehaviorTag {
    return this.monitor.getBehaviorTag(pid, this.switches.enable_behavior_trace);
  }

  getBehaviorProfileForPid(pid: number): ObservedProcessProfile | null {
    return this.monitor.getProfile(pid) ?? null;
  }

  getContextDebugInfo(allocSiteId: string, isShared = false, tick = this.lastTick): ContextDebugInfo {
    this.monitor.advanceClock(tick);
    const stat = this.store.contexts.get(buildContextKey(allocSiteId, isShared));
    const estimate = this.getEstimateForContext(allocSiteId, isShared, false, tick);
    const observed = stat && stat.lastPid > 0 ? this.monitor.getProfile(stat.lastPid) : undefined;
    return {
      allocSiteId,
      contextKey: buildContextKey(allocSiteId, isShared),
      windowSamples: stat?.windowSamples ?? 0,
      totalLifetimeClosed: stat?.totalLifetimeClosed ?? 0,
      fastCount: stat?.fastCount ?? 0,
      normalCount: stat?.normalCount ?? 0,
      slowCount: stat?.slowCount ?? 0,
      behaviorTag: estimate.behaviorTag,
      estimate,
      diskIoBlockedPermille: observed?.diskIoBlockedPermille ?? 0,
      netBlockedPermille: observed?.netBlockedPermille ?? 0,
    };
  }

  getAllContextDebugInfos(tick: number): ContextDebugInfo[] {
    // 基于排序后的上下文列表逐一生成诊断信息，保证 UI 表格行序稳定、跨运行指纹可对比。
    this.monitor.advanceClock(tick);
    return this.store.getSortedContexts().map((stat) =>
      this.getContextDebugInfo(stat.allocSiteId, stat.isShared, tick));
  }

  getFingerprintSummary(): string {
    // 策略层可复现指纹摘要：把排序后的各上下文键与滑窗计数拼成固定格式字符串，供无头实验校验策略内部状态一致。
    return this.store.getSortedContexts()
      .map((stat) => `${stat.contextKey}:${stat.windowSamples}:${stat.fastCount}:${stat.normalCount}:${stat.slowCount}:${stat.totalLifetimeClosed}`)
      .join(';');
  }

  getFallbackZoneId(): string {
    return fallbackZoneFor(this.zoneConfigs);
  }
}

/** 兼容旧构造方式的别名子类：new LifecyclePolicy(enableOnlineProfile)。 */
// 旧类名别名子类：委托父类布尔构造分支，保证历史测试与外部脚本引用 LifecyclePolicy 仍能正常运行。
export class LifecyclePolicy extends PolicyEngine {
  constructor(enableOnlineProfile = true) {
    super(enableOnlineProfile);
  }
}
