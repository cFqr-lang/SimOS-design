/**
 * PCB 管理器与进程状态派生（设计 §3.3）。
 *
 * K 与 M 的 PCB 一致引用约定（由 types.ts 契约锁定）：
 *  - PCB.pageTable === handle.pageTable
 *  - PCB.pfnToVpn === handle.pfnToVpn
 *  - PCB.vpnBitmap === handle.vpnBitmap
 */
import type {
  ProcessPageTableHandle, ProcessRole, TaskState, WorkloadKind, PCB,
} from '../../../01_组长_架构与内核/src/core/types';

export interface ProcessCreateOptions {
  pid: number;
  programName: string;
  ppid?: number;
  priority?: number;
  role?: ProcessRole;
  isKernelProcess?: boolean;
  threadLibKind?: 'KTHREAD' | 'ULT' | 'LWP' | 'FIBER';
  workloadHintForScenario?: WorkloadKind;
}

export class ProcessTable {
  // PCB 表以 pid 为主键索引；Map 查找为常数时间，对外顺序由 all() 显式排序保证确定性。
  private readonly processes = new Map<number, PCB>();
  // 自动分配 pid 从 1000 起跳，避开低位系统保留编号并降低与手工指定 pid 冲突的概率。
  private nextPid = 1000;

  create(options: ProcessCreateOptions, mapping: ProcessPageTableHandle): PCB {
    // 方案 §3.3 约束：pid 必须是正的安全整数且小于 1 亿上限；越界直接抛错，防止与内部逻辑序号编码混淆。
    if (!Number.isSafeInteger(options.pid) || options.pid <= 0 || options.pid >= 100_000_000) {
      throw new Error(`非法进程号 pid=${options.pid}`);
    }
    // 唯一性不变量：同一 pid 禁止重复建 PCB，避免后建进程覆盖前者的页表引用与文件描述符表。
    if (this.processes.has(options.pid)) throw new Error(`PID ${options.pid} 已存在`);
    // 组装 PCB 骨架：初态严格为 NEW（五态状态机起点），父进程缺省记 0，角色缺省 APP、优先级缺省 5。
    const pcb: PCB = {
      pid: options.pid,
      ppid: options.ppid ?? 0,
      programName: options.programName,
      role: options.role ?? 'APP',
      isKernelProcess: options.isKernelProcess ?? false,
      priority: options.priority ?? 5,
      state: 'NEW',
      // 文件描述符表、私有块集合与持锁集合按进程独立初始化，配合 `${pid}:...` 键保证进程间资源命名空间隔离。
      fdTable: new Map(),
      // 契约不变量（K/M 一致引用）：PCB 直接共享句柄的 pageTable、pfnToVpn、vpnBitmap 实例，禁止深拷贝导致两侧视图分裂。
      pageTable: mapping.pageTable,
      pfnToVpn: mapping.pfnToVpn,
      vpnBitmap: mapping.vpnBitmap,
      privateBlocks: new Set(),
      mutexHeld: new Set(),
      // 运行与阻塞统计清零、退出时刻置 null；kseIds 只保存 KSE 编号引用，KSE 实体统一由 ThreadTable 持有。
      cpuTimeUsedTicks: 0,
      exitTick: null,
      kseIds: [],
      workloadHintForScenario: options.workloadHintForScenario ?? 'CPU_HEAVY',
      diskIoBlockTotalTicks: 0,
      netBlockTotalTicks: 0,
      deadlineMissCount: 0,
      scriptData: {},
    };
    // 登记入表后再返回，保证返回瞬间即可按 pid 查到该 NEW 状态进程。
    this.processes.set(pcb.pid, pcb);
    return pcb;
  }

  allocatePid(): number {
    // 线性探测跳过仍占用的 pid；nextPid 单调递增不回退，避免 pid 复用串用旧进程残留资源。
    while (this.processes.has(this.nextPid)) this.nextPid += 1;
    const pid = this.nextPid;
    this.nextPid += 1;
    return pid;
  }

  get(pid: number): PCB | undefined {
    return this.processes.get(pid);
  }

  remove(pid: number): void {
    this.processes.delete(pid);
  }

  // 返回按 pid 升序排列的新数组：既提供稳定遍历次序，又防止调用方重排内部容器。
  all(): PCB[] {
    return [...this.processes.values()].sort((left, right) => left.pid - right.pid);
  }

  /**
   * 严格按 §3.3 优先级派生进程状态：
   * 任一 RUNNING → RUNNING；否则任一 READY → READY；否则存在 NEW → NEW；
   * 否则全部 TERMINATED（且非空）→ TERMINATED；其余含阻塞 → BLOCKED。
   * 空子状态列表（例如内核过滤掉 worldDriven 世界通道代表 KSE 后无普通子流可统计）保持当前进程状态不变，
   * 绝不据此误判 TERMINATED 或写入不可逆的 exitTick。
   */
  deriveState(pid: number, childStates: readonly TaskState[], tick: number): TaskState {
    // 先校验进程存在，再按方案 §3.3 固定优先级把全部子执行流状态聚合为单一 PCB 五态状态。
    const pcb = this.require(pid);
    if (childStates.length === 0) return pcb.state;
    let state: TaskState;
    // 聚合优先级 RUNNING > READY > NEW > BLOCKED > TERMINATED：任一子流在核上运行，进程整体即为 RUNNING。
    if (childStates.includes('RUNNING')) state = 'RUNNING';
    // 无 RUNNING 时看 READY，再其次看 NEW（反映存在刚创建尚未就绪派发的执行流）。
    else if (childStates.includes('READY')) state = 'READY';
    else if (childStates.includes('NEW')) state = 'NEW';
    // 前三者均不存在且含阻塞流时判 BLOCKED；只有非空 childStates 全为 TERMINATED 才会落入 TERMINATED。
    else if (childStates.includes('BLOCKED')) state = 'BLOCKED';
    else state = 'TERMINATED';
    // 防御性兜底：若未来扩展出其他非终止状态导致落入 else 分支，只要存在非 TERMINATED 子状态就强制归为 BLOCKED，绝不误判进程死亡。
    if (state === 'TERMINATED' && childStates.some((s) => s !== 'TERMINATED')) {
      // 混合状态（如无 NEW/READY/BLOCKED/RUNNING 但存在非终止态）兜底为 BLOCKED
      state = 'BLOCKED';
    }
    pcb.state = state;
    // 首次派生 TERMINATED 时记录退出 tick；空值合并赋值保证幂等，重复刷新不覆盖真实退出时刻。
    if (state === 'TERMINATED') pcb.exitTick ??= tick;
    return state;
  }

  private require(pid: number): PCB {
    const pcb = this.processes.get(pid);
    if (!pcb) throw new Error(`进程 ${pid} 不存在`);
    return pcb;
  }
}
