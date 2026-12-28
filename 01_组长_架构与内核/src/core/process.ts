/**
 * 进程表和 PCB 状态派生。
 *
 * 进程模块只管理进程元数据，不直接分配物理页。线程和内存之间的连接
 * 由 Kernel 总装层负责，避免 process.ts 反向依赖 memory.ts。
 */
import type { PCB, ProcessRole, TaskState, WorkloadKind } from './types';

export interface ProcessCreateOptions {
  pid: number;
  ppid?: number;
  programName?: string;
  role?: ProcessRole;
  isKernelProcess?: boolean;
  priority?: number;
  workloadHintForScenario?: WorkloadKind;
}

export class ProcessTable {
  private readonly processes = new Map<number, PCB>();

  create(options: ProcessCreateOptions): PCB {
    // PID 是进程表的主键，重复创建直接失败而不是覆盖旧 PCB。
    if (this.processes.has(options.pid)) throw new Error('PID 已存在: ' + options.pid);
    // 初始化所有账本字段，避免后续模块依赖隐式 undefined。
    const pcb: PCB = {
      pid: options.pid, ppid: options.ppid ?? 0, programName: options.programName ?? 'unnamed',
      role: options.role ?? 'APP', isKernelProcess: options.isKernelProcess ?? false,
      state: 'NEW', priority: options.priority ?? 5,
      workloadHintForScenario: options.workloadHintForScenario ?? 'CPU_HEAVY',
      fdTable: new Map(), privateBlocks: new Set(), kseIds: [], mutexHeld: new Set(),
      cpuTimeUsedTicks: 0, diskIoBlockTotalTicks: 0, netBlockTotalTicks: 0,
      exitTick: null, deadlineMissCount: 0, scriptData: {},
    };
    // 只有完成初始化后才把 PCB 放入全局表。
    this.processes.set(pcb.pid, pcb);
    return pcb;
  }

  get(pid: number): PCB | undefined { return this.processes.get(pid); }
  all(): PCB[] { return Array.from(this.processes.values()).sort((a, b) => a.pid - b.pid); }
  remove(pid: number): boolean { return this.processes.delete(pid); }

  deriveState(pid: number, childStates: TaskState[], tick: number): TaskState {
    // PCB 状态是子实体状态的派生视图，不允许调用方直接写入运行态。
    const pcb = this.processes.get(pid);
    if (!pcb) throw new Error('找不到进程: ' + pid);
    // RUNNING 优先级最高，界面需要优先显示正在消耗 CPU 的进程。
    if (childStates.includes('RUNNING')) pcb.state = 'RUNNING';
    else if (childStates.includes('READY')) pcb.state = 'READY';
    // 所有子实体退出后记录首次退出 tick。
    else if (childStates.every((state) => state === 'TERMINATED')) {
      pcb.state = 'TERMINATED';
      pcb.exitTick ??= tick;
    } else if (childStates.includes('NEW') && childStates.every((state) => state === 'NEW' || state === 'BLOCKED')) pcb.state = 'NEW';
    else if (childStates.includes('BLOCKED')) pcb.state = 'BLOCKED';
    return pcb.state;
  }
}
