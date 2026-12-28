/**
 * SimOS Kernel 总装器。
 *
 * Kernel 负责把进程表、线程表、调度器、同步对象、设备和内存管理器连接起来。
 * 它是桌面 UI 与无头实验的共同入口，两个运行模式都通过 tick/step/snapshot
 * 使用同一份状态转换代码。
 */
import type { ExecContext, ExecHost, KernelOptions, KernelSnapshot, KernelAllocRequest, MonitorEvent, PCB, LoadedInstr, SyscallInstr, SyscallStepStatus, MicroInstr } from './types';
import { MemoryManager } from './memory';
import { LifecyclePolicy } from './policy';
import { ProcessTable } from './process';
import { ThreadTable } from './threads';
import { Scheduler } from './scheduler';
import { SyncIpc } from './sync_ipc';
import { VirtualDevices } from './devices';
import { executeInstruction, SyscallContext } from './syscall';
import { loadFunction, stepContext } from '../world/interpreter';
import { NaturalFreeTable } from './runtime/natural_free';

export class Kernel implements ExecHost {
  // 组件表由 Kernel 统一持有，保证桌面模式和无头模式走同一份状态。
  readonly memory: MemoryManager;
  readonly processes = new ProcessTable();
  readonly threads = new ThreadTable();
  readonly scheduler: Scheduler;
  readonly sync = new SyncIpc();
  readonly devices = new VirtualDevices();
  readonly policy: LifecyclePolicy;
  private readonly scripts = new Map<string, LoadedInstr[]>();
  private readonly naturalFree = new NaturalFreeTable();
  private currentTick = 0;
  private readonly rootSeed: number;

  constructor(options: KernelOptions = {}) {
    // 根种子只在 Kernel 创建时读取，后续执行不依赖系统时间。
    this.rootSeed = options.rootSeed ?? 1;
    // 物理页数量通过选项注入，测试可以用小页池快速覆盖边界。
    this.memory = new MemoryManager(options.totalFrames ?? 4096);
    // 调度器的核数和时间片固定到当前实例，不从全局变量读取。
    this.scheduler = new Scheduler(options.cpuCount ?? 4, options.quantumTicks ?? 20);
    // 在线学习开关只影响策略，不改变内核事件产生顺序。
    this.policy = new LifecyclePolicy(options.policySwitches?.enableOnlineProfile ?? true);
  }

  get tick(): number { return this.currentTick; }

  createProcess(programName: string, pid: number, priority = 5): PCB {
    // 先建立 PCB，再建立主 KSE，确保线程表始终能反查所属进程。
    const pcb = this.processes.create({ pid, programName, priority });
    this.threads.createKse(pcb, 'PROCESS_MAIN', this.rootSeed + pid, priority);
    return pcb;
  }

  createKlt(pid: number, scriptFunc: string, seed = this.rootSeed): number {
    // KLT 是内核直接可见的调度实体。
    const pcb = this.processes.get(pid);
    if (!pcb) throw new Error('找不到进程: ' + pid);
    const kse = this.threads.createKse(pcb, 'KLT', seed, pcb.priority);
    // 执行入口只保存函数名，实际指令由解释器从脚本表读取。
    kse.execContext.currentFunc = scriptFunc;
    // 内核栈和用户栈使用不同 channel，避免进入业务寿命画像。
    kse.kernelStackBlockId = this.allocateInternalStack(pid, kse.kseId, 'KERNEL_STACK', true);
    kse.userStackBlockId = this.allocateInternalStack(pid, kse.kseId, 'USER_STACK', false);
    return kse.kseId;
  }

  createUlt(pid: number, boundKseId: number, scriptFunc: string, seed = this.rootSeed): number {
    // ULT 不新建 KSE，只把用户执行流绑定到已有载体。
    const pcb = this.processes.get(pid);
    if (!pcb) throw new Error('找不到进程: ' + pid);
    const ucb = this.threads.createUcb(pcb, 'ULT', boundKseId, seed, pcb.priority);
    ucb.execContext.currentFunc = scriptFunc;
    ucb.userStackBlockId = this.allocateInternalStack(pid, boundKseId, 'USER_STACK', false, ucb.utid);
    return ucb.utid;
  }

  createFiber(pid: number, boundKseId: number, scriptFunc: string, seed = this.rootSeed): number {
    // Fiber 使用 ExecContext 保存现场，不申请独立模拟用户栈。
    const pcb = this.processes.get(pid);
    if (!pcb) throw new Error('找不到进程: ' + pid);
    const ucb = this.threads.createUcb(pcb, 'FIBER', boundKseId, seed, pcb.priority);
    ucb.execContext.currentFunc = scriptFunc;
    return ucb.utid;
  }

  terminateKse(kseId: number): void {
    // 退出时先回收内部栈，再改变线程状态，避免留下不可达块。
    const kse = this.threads.getKse(kseId);
    if (!kse) return;
    if (kse.kernelStackBlockId > 0) this.memory.kernelFreeInternal(kse.kernelStackBlockId, this.currentTick, 'EXIT_RECLAIM');
    if (kse.userStackBlockId > 0) this.memory.kernelFreeInternal(kse.userStackBlockId, this.currentTick, 'EXIT_RECLAIM');
    this.threads.terminateKse(kseId);
  }

  step(ticks = 1): void {
    // 负数和小数 tick 没有物理意义，统一截断到非负整数。
    const count = Math.max(0, Math.floor(ticks));
    for (let index = 0; index < count; index += 1) {
      // 全局虚拟时钟每轮只前进一个 tick。
      this.currentTick += 1;
      // 自然释放先于调度发生，释放结果会进入本 tick 的可见状态。
      for (const entry of this.naturalFree.due(this.currentTick)) {
        this.free(entry.blockId, entry.ownerTag);
      }
      const kses = this.threads.allKses();
      // 定时阻塞实体先唤醒，再参与本 tick 调度。
      this.scheduler.wakeExpired(kses, this.currentTick);
      this.scheduler.schedule(kses);
      // 每个正在运行且有脚本的 KSE 最多推进一条微指令。
      for (const kse of kses) {
        if (kse.state !== 'RUNNING' || this.getFunction(kse.execContext.currentFunc).length === 0) continue;
        const status = this.stepContext(kse.execContext, kse.pid, kse.kseId, null);
        if (status.state === 'BLOCKED') kse.state = 'BLOCKED';
        if (status.state === 'TERMINATED') kse.state = 'TERMINATED';
      }
      // 指令执行之后再扣减时间片和内核债务。
      this.scheduler.tick(kses);
      for (const kse of kses) {
        const pcb = this.processes.get(kse.pid);
        if (pcb && kse.state === 'RUNNING') pcb.cpuTimeUsedTicks += 1;
      }
    }
  }

  allocate(req: KernelAllocRequest) {
    // 分配器先决定物理结果，Kernel 再把已经发生的 ALLOC 事件交给策略。
    const outcome = this.memory.sysAlloc(req);
    if (outcome.ok) {
      const event: MonitorEvent = {
        type: 'ALLOC', tick: req.tick, blockId: outcome.blockId, pid: req.pid,
        ownerKseId: req.kseId, sizeBytes: req.sizeBytes, allocSiteId: req.allocSiteId,
        isShared: req.isShared, isKernelOwned: req.isKernelOwned,
      };
      this.policy.recordAllocation(event);
      this.policy.onKernelEvent(event);
    }
    return outcome;
  }

  free(blockId: number, actorTag: string): boolean {
    // 用户释放必须通过持有者标签校验，内部释放使用 kernelFreeInternal。
    const result = this.memory.sysFree(blockId, actorTag, this.currentTick);
    if (result) this.policy.onKernelEvent({ type: 'FREE', tick: this.currentTick, blockId, reason: 'SYS_FREE' });
    return result;
  }

  loadScript(name: string, instructions: MicroInstr[]): void {
    // 装载阶段展开 LOOP，运行阶段只处理扁平 LoadedInstr。
    this.scripts.set(name, loadFunction(instructions));
  }

  getFunction(name: string): LoadedInstr[] {
    return this.scripts.get(name) ?? [];
  }

  submitInstruction(request: SyscallInstr): SyscallStepStatus {
    // 这是解释器和内核副作用之间的唯一桥接点。
    const context: SyscallContext = { memory: this.memory, devices: this.devices, sync: this.sync, tick: this.currentTick, pcb: this.processes.get(request.pid) };
    return executeInstruction(request, context);
  }

  stepContext(context: ExecContext, pid: number, kseId: number, utid: number | null): SyscallStepStatus {
    // 解释器负责控制流，Kernel 负责把系统调用连接到真实组件。
    return stepContext(context, this.scripts, this, pid, kseId, utid);
  }

  scheduleNaturalFree(blockId: number, plannedFreeTick: number, ownerTag: string): void {
    // 固定到期时间进入有序表，不让工作线程长时间 SLEEP 破坏到达率。
    this.naturalFree.schedule({ blockId, plannedFreeTick, ownerTag });
  }

  private allocateInternalStack(pid: number, kseId: number, channel: 'USER_STACK' | 'KERNEL_STACK', isKernelStack: boolean, creatorUtid: number | null = null): number {
    // 栈分配使用显式内部通道，阻止栈块进入业务寿命学习窗口。
    const result = this.memory.sysAlloc({
      pid, kseId, creatorUtid, sizeBytes: isKernelStack ? 16384 : 8192,
      isShared: false, isKernelOwned: isKernelStack, isKernelStack, channel,
      allocSiteId: channel + '@internal', anchor: null, tick: this.currentTick,
    });
    return result.ok ? result.blockId : 0;
  }

  snapshot(): KernelSnapshot {
    // 快照只复制顶层集合，UI 不应直接修改内核内部 Map 和 Set。
    const processes = this.processes.all();
    return {
      tick: this.currentTick,
      processes,
      kses: this.threads.allKses(),
      ucbs: this.threads.allUcbs(),
      memory: this.memory.getRenderSnapshot(this.currentTick),
      metrics: this.memory.getMetrics(),
      estimates: [],
    };
  }

  verify(): string[] {
    // 组长门禁统一从 Kernel 入口读取底座不变量错误。
    return this.memory.verifyInvariants();
  }

  reset(seed = this.rootSeed): Kernel {
    return new Kernel({ rootSeed: seed, cpuCount: this.scheduler.cpuCount, quantumTicks: this.scheduler.quantumTicks });
  }
}

export function createKernel(options?: KernelOptions): Kernel {
  return new Kernel(options);
}
