/** 内核生命周期追踪器：只消费已发生的 MonitorEvent，维护进程客观观测画像（设计 §5.2）。 */
// 生命周期追踪器类型导入：本模块只维护“过去与现在已经发生”的系统观测指标，绝不接触未来真值。
import type { BehaviorTag, MonitorEvent, ProcessRole, ThreadModel } from '../../../../01_组长_架构与内核/src/core/types';

// 进程级可观测画像：所有字段均可由进程执行、系统调用、调度统计与文件描述符事件直接观测得出。
export interface ObservedProcessProfile {
  pid: number;
  // 首次观测到该进程的 tick；进程年龄 ageTicks 由当前时钟减去它得到。
  firstSeenTick: number;
  ageTicks: number;
  lastEventTick: number;
  // 最近至多 64 条系统调用名（按时间先后升序），用于循环周期匹配与文件操作占比统计。
  recentSyscalls: string[];
  // 三类文件描述符计数：监听套接字、活跃套接字与普通文件描述符数。
  listenFdCount: number;
  activeSocketFdCount: number;
  regularFileFdCount: number;
  cpuTimeTotal: number;
  // 平均连续 CPU 运行段长度（未被打断的 CPU 突发的均值）。
  avgCpuBurstTicks: number;
  // 是否检测到周期 3~6 的系统调用循环且连续重复 >=3 次。
  isRecurringLoop: boolean;
  serviceLoopRepeat: number;
  // 最近统计窗口的磁盘阻塞 tick、网络阻塞 tick 及窗口长度，用于换算阻塞时间千分比。
  diskIoBlockedTicks: number;
  netBlockedTicks: number;
  windowSpanTicks: number;
  activeKseCount: number;
  diskIoBlockedPermille: number;
  netBlockedPermille: number;
  isKernelProcess: boolean;
  role: ProcessRole;
  programName: string;
  threadLibKind: ThreadModel;
}

// 进程内部可变状态：在对外画像基础上额外保留定长环形队列、KSE 集合与未闭合突发统计游标。
interface ProcessInternalState {
  profile: ObservedProcessProfile;
  syscallRing: Array<string | undefined>;
  syscallHead: number;
  syscallTotal: number;
  activeKseIds: Set<number>;
  currentBurstTicks: number;
  completedBurstTicks: number;
  completedBurstCount: number;
}

export class LifecycleMonitor {
  private readonly processes = new Map<number, ProcessInternalState>();
  private currentTick = 0;

  advanceClock(tick: number): void {
    // 时钟单调递增；同步刷新所有已见进程的年龄，保证不看事件只推时钟时 ageTicks 也准确增长。
    if (Number.isFinite(tick) && tick > this.currentTick) this.currentTick = tick;
    for (const state of this.processes.values()) {
      state.profile.ageTicks = Math.max(0, this.currentTick - state.profile.firstSeenTick);
    }
  }

  onTick(tick: number): void {
    this.advanceClock(tick);
  }

  hasProcess(pid: number): boolean {
    return this.processes.has(pid);
  }

  getProfile(pid: number): ObservedProcessProfile | undefined {
    const state = this.processes.get(pid);
    if (!state) return undefined;
    state.profile.ageTicks = Math.max(0, this.currentTick - state.profile.firstSeenTick);
    // 返回浅拷贝并复制 recentSyscalls 数组，防止外部调用方修改数组污染内部环形缓冲视图。
    return { ...state.profile, recentSyscalls: [...state.profile.recentSyscalls] };
  }

  getAllProfiles(): ObservedProcessProfile[] {
    // 按 PID 数值升序排序输出，保证多进程列表展示与测试快照顺序稳定可复现。
    return [...this.processes.keys()]
      .sort((a, b) => a - b)
      .map((pid) => this.getProfile(pid)!)
      .filter((p): p is ObservedProcessProfile => p !== undefined);
  }

  // 获取或创建进程观测状态：首次见到该 PID 时初始化 64 槽 syscall 环形缓冲与全零统计字段。
  private ensureProcess(pid: number, tick: number): ProcessInternalState {
    this.advanceClock(tick);
    let state = this.processes.get(pid);
    if (!state) {
      // 初始画像字段分三组：身份与年龄时间戳、历史观测序列与三类 fd 计数、CPU 突发/循环/阻塞及静态属性默认值。
      const profile: ObservedProcessProfile = {
        // 身份与生命周期起点：年龄初始取 max(0, currentTick-tick) 兼容乱序事件补录。
        pid, firstSeenTick: tick, ageTicks: Math.max(0, this.currentTick - tick), lastEventTick: tick,
        recentSyscalls: [], listenFdCount: 0, activeSocketFdCount: 0, regularFileFdCount: 0,
        cpuTimeTotal: 0, avgCpuBurstTicks: 0, isRecurringLoop: false, serviceLoopRepeat: 0,
        diskIoBlockedTicks: 0, netBlockedTicks: 0, windowSpanTicks: 0, activeKseCount: 1,
        diskIoBlockedPermille: 0, netBlockedPermille: 0,
        isKernelProcess: false, role: 'APP', programName: '', threadLibKind: 'KLT',
      };
      state = {
        // 内部状态：64 槽预填 undefined 的环形数组与游标，以及当前未闭合 burst 游标（初值 0）。
        profile, syscallRing: new Array<string | undefined>(64).fill(undefined),
        syscallHead: 0, syscallTotal: 0, activeKseIds: new Set<number>(),
        currentBurstTicks: 0, completedBurstTicks: 0, completedBurstCount: 0,
      };
      this.processes.set(pid, state);
    } else if (tick > state.profile.lastEventTick) {
      // 已存在进程只在事件时刻更新时刷新 lastEventTick，不回退时钟。
      state.profile.lastEventTick = tick;
    }
    state.profile.ageTicks = Math.max(0, Math.max(this.currentTick, state.profile.lastEventTick) - state.profile.firstSeenTick);
    return state;
  }

  // 结束当前连续 CPU 运行段（burst）：把未闭合运行段并入已完成总和并重算均值，用于衡量计算密集程度。
  private flushBurst(state: ProcessInternalState): void {
    if (state.currentBurstTicks > 0) {
      state.completedBurstTicks += state.currentBurstTicks;
      state.completedBurstCount += 1;
      state.currentBurstTicks = 0;
    }
    state.profile.avgCpuBurstTicks = state.completedBurstCount > 0
      ? Math.round(state.completedBurstTicks / state.completedBurstCount)
      : 0;
  }

  // 压入一条系统调用并检测周期循环：用于识别网络服务循环（accept/read/write/close 固定序列反复出现）。
  private pushSyscall(state: ProcessInternalState, name: string): void {
    state.syscallRing[state.syscallHead] = name;
    state.syscallHead = (state.syscallHead + 1) % 64;
    state.syscallTotal += 1;
    const count = Math.min(64, state.syscallTotal);
    // 把环形队列展开成按时间正序排列的数组，使倒数比较下标直观可读。
    const ordered: string[] = [];
    const start = (state.syscallHead - count + 64) % 64;
    for (let i = 0; i < count; i += 1) ordered.push(state.syscallRing[(start + i) % 64]!);
    state.profile.recentSyscalls = ordered;

    let repeat = 0;
    // 检测周期长度 3、4、5、6 的重复序列（常见服务循环典型周期落在 3~6 个系统调用之间）。
    for (let period = 3; period <= 6; period += 1) {
      // 至少要能放下 3 个完整周期才有资格判为循环（下面 count < period*3 跳过不足 3 轮的情况）。
      if (count < period * 3) continue;
      let matched = true;
      // 先验证最近两个周期（2*period 个调用）完全相等，作为重复成立的快速初筛。
      for (let i = 0; i < period * 2; i += 1) {
        if (ordered[count - 1 - i] !== ordered[count - 1 - period - i]) {
          matched = false;
          break;
        }
      }
      if (!matched) continue;
      // 初筛通过后继续向前回溯数连续重复轮数（上限 12 轮），得到准确的连续循环次数。
      let times = 2;
      while ((times + 1) * period <= count && times < 12) {
        let nextSame = true;
        for (let j = 0; j < period; j += 1) {
          if (ordered[count - 1 - times * period - j] !== ordered[count - 1 - j]) {
            nextSame = false;
            break;
          }
        }
        if (!nextSame) break;
        times += 1;
      }
      // 多个周期长度同时匹配时取最大重复次数（如周期 3 重复 6 次也会表现为周期 6 重复 3 次）。
      repeat = Math.max(repeat, times);
    }
    state.profile.serviceLoopRepeat = repeat;
    state.profile.isRecurringLoop = repeat >= 3;
  }

  onEvent(ev: MonitorEvent): void {
    // FREE 事件时间字段是 freeTick，其它事件是 tick；统一取出事件逻辑时间。
    const tick = ev.type === 'FREE' ? ev.freeTick : ev.tick;
    switch (ev.type) {
      case 'EXEC': {
        // 装载程序时刷新程序名、业务角色、是否内核进程与线程模型。
        const state = this.ensureProcess(ev.pid, tick);
        state.profile.programName = ev.programName;
        state.profile.role = ev.role;
        state.profile.isKernelProcess = ev.isKernelProcess;
        state.profile.threadLibKind = ev.threadLibKind;
        return;
      }
      case 'SPAWN': {
        // 新建执行流加入活跃 KSE 集合并同步数量（至少为 1，防主线程未走 SPAWN 时除零）。
        const state = this.ensureProcess(ev.pid, tick);
        state.activeKseIds.add(ev.kseId);
        state.profile.activeKseCount = Math.max(1, state.activeKseIds.size);
        return;
      }
      case 'SYSCALL': {
        const state = this.ensureProcess(ev.pid, tick);
        // 非阻塞调用加 '_nb' 后缀区分：带 nb 的尝试调用不构成阻塞等待边界。
        const name = ev.nonBlock ? ev.syscallName + '_nb' : ev.syscallName;
        this.pushSyscall(state, name);
        const lower = ev.syscallName.toLowerCase();
        // 阻塞型 I/O、睡眠或锁等待会切断连续 CPU 计算段，触发 burst 结算。
        if (!ev.nonBlock && (lower.includes('read') || lower.includes('sock') || lower.includes('sleep')
            || lower.includes('lock') || lower.includes('sem') || lower.includes('pop'))) {
          this.flushBurst(state);
        }
        return;
      }
      case 'SCHED_STAT': {
        const state = this.ensureProcess(ev.pid, tick);
        const span = Math.max(1, ev.windowSpanTicks);
        const kses = Math.max(1, ev.activeKseCount);
        // 分母用 窗口跨度 * 活跃 KSE 数（总可用 CPU 时间片），把阻塞 tick 归一化为进程级阻塞千分比并夹到 [0,1000]。
        const denom = span * kses;
        state.profile.cpuTimeTotal += Math.max(0, ev.cpuUsedDeltaTicks);
        state.profile.diskIoBlockedTicks = Math.max(0, ev.diskIoBlockedDeltaTicks);
        state.profile.netBlockedTicks = Math.max(0, ev.netBlockedDeltaTicks);
        state.profile.windowSpanTicks = ev.windowSpanTicks;
        state.profile.activeKseCount = ev.activeKseCount;
        state.profile.diskIoBlockedPermille = Math.min(1000, Math.floor(Math.max(0, ev.diskIoBlockedDeltaTicks) * 1000 / denom));
        state.profile.netBlockedPermille = Math.min(1000, Math.floor(Math.max(0, ev.netBlockedDeltaTicks) * 1000 / denom));

        // 按活跃 KSE 均摊窗口运行强度：单活跃 KSE 平均每窗口运行 >=25% 时间片才视为连续计算段延续，
        // 避免把数百并发 KSE 在 20 tick 窗口里的总 cpuUsedDeltaTicks 错累加成一个超长单段 burst。
        // 若不除以 kses，高并发多线程服务会因为大量线程并行占用 CPU 被误判成单段超长 CPU 密集计算！
        const perKseCpu = Math.floor(Math.max(0, ev.cpuUsedDeltaTicks) / kses);
        if (ev.diskIoBlockedDeltaTicks > 0 || ev.netBlockedDeltaTicks > 0 || perKseCpu < Math.ceil(span * 0.25)) {
          this.flushBurst(state);
        } else {
          // 未发生 I/O 阻塞且人均运行强度达标：当前 burst 延续一个窗口长度 span，并把进行中的 burst 计入实时均值。
          state.currentBurstTicks += span;
          const totalTicks = state.completedBurstTicks + state.currentBurstTicks;
          const totalCount = state.completedBurstCount + 1;
          state.profile.avgCpuBurstTicks = Math.round(totalTicks / totalCount);
        }
        return;
      }
      case 'FD_CHANGE': {
        // 文件描述符变化只更新三类计数快照，不做累加，避免开关多次造成计数漂移。
        const state = this.ensureProcess(ev.pid, tick);
        state.profile.listenFdCount = ev.listenFdCount;
        state.profile.activeSocketFdCount = ev.activeSocketFdCount;
        state.profile.regularFileFdCount = ev.regularFileFdCount;
        return;
      }
      case 'ALLOC':
        this.ensureProcess(ev.pid, tick);
        return;
      case 'FREE':
        this.ensureProcess(ev.pid, ev.freeTick);
        return;
      case 'KERNEL_TASK':
      case 'QUEUE_TRANSFER':
        this.advanceClock(tick);
        return;
    }
  }

  getBehaviorTag(pid: number, enableBehaviorTrace: boolean): BehaviorTag {
    // 行为追踪开关关闭（如 A2 消融）或尚未见过该进程时统一返回 BT_UNKNOWN（对应均匀先验）。
    if (!enableBehaviorTrace) return 'BT_UNKNOWN';
    const state = this.processes.get(pid);
    if (!state) return 'BT_UNKNOWN';
    const p = state.profile;
    p.ageTicks = Math.max(0, Math.max(this.currentTick, p.lastEventTick) - p.firstSeenTick);

    // 严格按 §5.2.2 优先级 1..7 从上到下首个命中判定。
    // 为什么严格按固定优先级：若不按优先级互斥判定，多线程守护进程可能同时满足循环、套接字与阻塞多个条件，
    // 固定优先级保证任一进程在任一时刻只映射到唯一一个行为标签，避免标签抖动改变先验。
    // 优先级 1：内核进程守护标签（先验 85% 慢寿命）。
    if (p.isKernelProcess) return 'BT_KERNEL_DAEMON';
    // 优先级 2：网络服务器——存在稳定系统调用循环，且监听套接字 >=1 或活跃套接字 >=4 或角色为 DAEMON。
    if (p.isRecurringLoop && (p.listenFdCount >= 1 || p.activeSocketFdCount >= 4 || p.role === 'DAEMON')) {
      return 'BT_NET_SERVER';
    }
    // 优先级 3：会话工作线程——网络阻塞占比高（>=500‰）或持有活跃套接字且磁盘阻塞不高。
    if (p.netBlockedPermille >= 500 || (p.activeSocketFdCount >= 1 && p.diskIoBlockedPermille < 500)) {
      return 'BT_SESSION_WORKER';
    }
    // 优先级 4：磁盘 I/O 密集型短事务——磁盘阻塞 >=600‰ 且进程年龄 >=40 tick（排除刚出生还没跑起来的噪声）。
    if (p.diskIoBlockedPermille >= 600 && p.ageTicks >= 40) return 'BT_IO_HEAVY_TRANSIENT';
    // 优先级 5：批处理文件流——非稳定循环、年龄 >=10 且最近系统调用 >=6 条中文件 open/read/write/close 占一半以上。
    if (p.ageTicks >= 10 && !p.isRecurringLoop && p.recentSyscalls.length >= 6) {
      let fileCalls = 0;
      for (const name of p.recentSyscalls) {
        if (/open|read|write|close/i.test(name)) fileCalls += 1;
      }
      if (fileCalls * 2 >= p.recentSyscalls.length) return 'BT_BATCH_STREAM';
    }
    // 优先级 6：持续计算型——I/O 阻塞总占比 <=200‰ 且平均连续 CPU 运行段 >=50 tick。
    if (p.diskIoBlockedPermille + p.netBlockedPermille <= 200 && p.avgCpuBurstTicks >= 50) {
      return 'BT_CPU_SUSTAINED';
    }
    // 优先级 7：均不命中回退 BT_UNKNOWN。
    return 'BT_UNKNOWN';
  }
}
