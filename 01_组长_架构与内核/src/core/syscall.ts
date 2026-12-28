/**
 * 微指令系统调用边界。
 *
 * 该文件把解释器可请求的动作收敛为一个窄接口。复杂副作用由 Kernel
 * 总装层执行，解释器不会直接访问内存表、设备表或调度器内部字段。
 */
import type { ExecContext, KernelAllocRequest, MicroInstr, PCB, SyscallInstr, SyscallStepStatus } from './types';
import { MemoryManager } from './memory';
import { SyncIpc } from './sync_ipc';
import { VirtualDevices } from './devices';

export interface SyscallContext {
  memory: MemoryManager;
  devices: VirtualDevices;
  sync: SyncIpc;
  tick: number;
  pcb?: PCB;
}

export function executeInstruction(request: SyscallInstr, context: SyscallContext): SyscallStepStatus {
  // 每条微指令都使用同一执行流上下文，保证变量和 pending 状态不丢失。
  const instr = request.instr;
  const ctx: ExecContext = request.context;
  // KSE/UCB 标签用于 sys_free 的唯一持有者校验。
  const tag = request.utid === null ? request.pid + ':' + request.kseId : request.pid + ':u' + request.utid;

  switch (instr.op) {
    case 'OPEN': {
      // 文件描述符必须写入真实 PCB，不能创建脱离进程表的临时 fd。
      if (!context.pcb) return { state: 'COMPLETED', result: -1 };
      const fd = context.devices.open(context.pcb, instr.fileKey, false, context.tick);
      ctx.localVars.set(instr.saveFdAs, fd);
      return { state: 'COMPLETED', result: fd };
    }
    case 'CLOSE': {
      // 关闭动作目前由设备层维护 fd 账本，变量只保存脚本返回结果。
      const fd = ctx.localVars.get(instr.fdVar) ?? -1;
      return { state: 'COMPLETED', result: fd >= 0 ? 0 : -1 };
    }
    case 'LOCK': {
      // 未获锁时只提交一次请求，并把当前 pc 保留在 LOCK 指令上。
      const acquired = context.sync.lock(request.pid, instr.mutexName, tag);
      if (!acquired) {
        ctx.pendingOp = { kind: 'BLOCKING_SYSCALL', opSeq: ++ctx.nextOpSeq, syscallName: 'LOCK', argSnapshot: { mutexName: instr.mutexName }, resumePc: ctx.pc, pendingResult: null };
        return { state: 'BLOCKED', result: -1 };
      }
      return { state: 'COMPLETED', result: 0 };
    }
    case 'UNLOCK': {
      // SyncIpc 在这里直接把锁授予 FIFO 队首等待者。
      const next = context.sync.unlock(request.pid, instr.mutexName, tag);
      return { state: 'COMPLETED', result: next ? 0 : -1 };
    }
    case 'SEM_WAIT': {
      // 信号量不足进入 pending，唤醒后由上层恢复收尾。
      if (!context.sync.semWait(request.pid, instr.semName)) {
        ctx.pendingOp = { kind: 'BLOCKING_SYSCALL', opSeq: ++ctx.nextOpSeq, syscallName: 'SEM_WAIT', argSnapshot: { semName: instr.semName }, resumePc: ctx.pc, pendingResult: null };
        return { state: 'BLOCKED', result: -1 };
      }
      return { state: 'COMPLETED', result: 0 };
    }
    case 'SEM_POST':
      // post 不产生阻塞，唤醒策略由 Kernel 下一轮调度完成。
      context.sync.semPost(request.pid, instr.semName);
      return { state: 'COMPLETED', result: 0 };
    case 'PUSH_Q': {
      // 入队前确认句柄有效，并清空生产者局部变量表示所有权已移交。
      const blockId = ctx.localVars.get(instr.varName) ?? 0;
      if (blockId <= 0) return { state: 'COMPLETED', result: -1 };
      context.sync.push(instr.queueName, blockId);
      ctx.localVars.set(instr.varName, 0);
      return { state: 'COMPLETED', result: blockId };
    }
    case 'POP_Q': {
      // 空队列只记录 pending，不在这里重复提交出队副作用。
      const blockId = context.sync.pop(instr.queueName);
      if (blockId === null) {
        ctx.pendingOp = { kind: 'BLOCKING_SYSCALL', opSeq: ++ctx.nextOpSeq, syscallName: 'POP_Q', argSnapshot: { queueName: instr.queueName, saveAs: instr.saveAs }, saveResultAs: instr.saveAs, resumePc: ctx.pc, pendingResult: null };
        return { state: 'BLOCKED', result: -1 };
      }
      ctx.localVars.set(instr.saveAs, blockId);
      return { state: 'COMPLETED', result: blockId };
    }
    case 'IO_READ': {
      // 非阻塞读遇忙返回 EAGAIN，不创建尚未 READY 的页缓存。
      const fd = ctx.localVars.get(instr.fdVar) ?? -1;
      if (instr.nonBlock && fd < 0) {
        ctx.lastSyscallResult = -11;
        if (instr.saveResultAs) ctx.localVars.set(instr.saveResultAs, -11);
        return { state: 'YIELDED', result: -11 };
      }
      return { state: 'COMPLETED', result: Math.max(0, instr.size) };
    }
    case 'SOCK':
      // 非阻塞接收同样用 EAGAIN + YIELD 表达异步轮询。
      if (instr.nonBlock && instr.action === 'RECV') return { state: 'YIELDED', result: -11 };
      return { state: 'COMPLETED', result: 0 };
    case 'MALLOC': {
      // MALLOC 不携带寿命真值，站点键来自静态 LoadedInstr.siteTag。
      const allocation: KernelAllocRequest = {
        pid: request.pid, kseId: request.kseId, creatorUtid: request.utid,
        sizeBytes: instr.size, isShared: instr.shared ?? false, isKernelOwned: false,
        isKernelStack: false, channel: 'BUSINESS', allocSiteId: request.context.currentFunc + '@' + (request.siteTag ?? 'unknown'),
        anchor: null, tick: context.tick,
      };
      const outcome = context.memory.sysAlloc(allocation);
      if (!outcome.ok) return { state: 'BLOCKED', result: -1 };
      ctx.localVars.set(instr.saveAs, outcome.blockId);
      return { state: 'COMPLETED', result: outcome.blockId };
    }
    case 'FREE': {
      // 句柄为 0 时按空操作处理，避免失败申请污染释放路径。
      const blockId = ctx.localVars.get(instr.varName) ?? 0;
      if (blockId > 0) context.memory.sysFree(blockId, tag, context.tick);
      return { state: 'COMPLETED', result: 0 };
    }
    case 'TOUCH': {
      // TOUCH 只检查句柄是否仍存活，不直接暴露物理页地址。
      const blockId = ctx.localVars.get(instr.varName) ?? 0;
      return { state: 'COMPLETED', result: blockId > 0 && context.memory.getBlock(blockId) ? blockId : 0 };
    }
    case 'SLEEP':
      // SLEEP 只返回让出预算的结果，具体 blockUntilTick 由调度层写入。
      return { state: 'YIELDED', result: Math.max(0, instr.ticks) };
    case 'YIELD':
      // 主动让出当前预算，不增加内核上下文切换债务。
      return { state: 'YIELDED', result: 0 };
    case 'EXIT':
      // EXIT 由 Kernel 统一回收栈和剩余句柄。
      return { state: 'TERMINATED', result: 0 };
    default:
      return { state: 'COMPLETED', result: 0 };
  }
}
