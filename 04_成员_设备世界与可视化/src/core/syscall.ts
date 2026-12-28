/**
 * 系统调用接口层与阻塞恢复收尾（设计 §3.5 / §3.5.1，L356-380）。
 *
 * 铁律：
 *  - 阻塞时 pendingOp 记录现场、pc 不动；只有正常完成返回 ADVANCE 才由解释器推进 pc；
 *  - 唤醒只写 pendingResult（POP_Q 保持 null）并置 READY；恢复收尾绝不重抢锁、不重减 count、不重执行 IO/SOCK；
 *  - UCB 宿主收尾末尾才清除 blockedOnBehalfOfUtid；POP_Q 抢空再挂起时保留原 pendingOp 与现场。
 */
import type {
  BlockReason, ExecContext, KSE, PCB, PendingOp, SyscallInstr, SyscallStepStatus, UCB,
} from '../../../01_组长_架构与内核/src/core/types';
import type { MemoryManager } from '../../../03_成员_内存管理与寿命策略/src/core/memory';
import type { VirtualDevices } from './devices';
import { SyncIpc } from '../../../02_成员_进程线程与调度/src/core/sync_ipc';

type SpawnInstr = Extract<SyscallInstr, { op: 'SPAWN_KLT' | 'SPAWN_ULT' | 'SPAWN_FIBER' }>;

export function buildAllocSiteId(funcName: string, siteTag: string): string {
  // 分配站点规范键格式为 `${funcName}@${siteTag}`，与解释器、寿命画像统计的站点标识保持一致，确保寿命学习能精确对号。
  return `${funcName}@${siteTag}`;
}

type BlockingSyscallName = Extract<NonNullable<PendingOp>, { kind: 'BLOCKING_SYSCALL' }>['syscallName'];

export interface SyscallContext {
  memory: MemoryManager;
  devices: VirtualDevices;
  sync: SyncIpc;
  tick: number;
  pcb: PCB;
  carrier: KSE;
  ucb?: UCB;
  tag: string;
  allocSiteId: string;
  emitSyscall: (syscallName: string, nonBlock: boolean) => void;
  block: (reason: BlockReason) => void;
  wake: (tag: string, expected: BlockingSyscallName, result: number | null) => void;
  grantLockToTag: (tag: string, mutexId: string) => void;
  /** 按场景 diskModifiers.pinUserBufPermille 做确定性取模判定。 */
  shouldPinRead: (readSeq: number) => boolean;
  getDiskLatencyPermille: () => number;
  /** 模板未显式提供用户缓冲句柄时，为该宿主提供的业务 DMA 接收缓冲块（用于 pinBufferForDma）。 */
  getDmaUserBuf: () => number;
  spawn: (call: SpawnInstr) => SyscallStepStatus;
}

function heldSet(env: SyscallContext): Set<string> {
  // 持锁集合归属规则：UCB 执行时锁记在 UCB.heldMutexIds 上（按用户级线程粒度追踪退出孤儿锁），纯 KSE 执行时记在载体 KSE 上。
  return env.ucb ? env.ucb.heldMutexIds : env.carrier.heldMutexIds;
}

function advance(ctx: ExecContext, value: number, saveAs?: string): SyscallStepStatus {
  // 同步完成统一出口：写 lastSyscallResult，若指定 saveAs 则同步写局部变量，最后返回 ADVANCE 交由解释器推进 pc。
  ctx.lastSyscallResult = value;
  if (saveAs !== undefined) ctx.localVars.set(saveAs, value);
  return 'ADVANCE';
}

function blockOnSyscall(
  ctx: ExecContext,
  env: SyscallContext,
  reason: BlockReason,
  syscallName: BlockingSyscallName,
  argSnapshot: Record<string, string | number | boolean | null>,
  saveResultAs?: string,
): SyscallStepStatus {
  // 阻塞现场封存铁律（方案 §3.5.1）：记录 pendingOp（参数快照与结果暂存槽）但绝不推进 pc；resumePc 预存为 pc+1，等恢复收尾真正完成才跳转。
  ctx.pendingOp = {
    kind: 'BLOCKING_SYSCALL',
    opSeq: ++ctx.nextOpSeq,
    syscallName,
    argSnapshot,
    pendingResult: null,
    saveResultAs,
    resumePc: ctx.pc + 1,
  };
  // 若因等锁阻塞则同步记录载体 waitingMutexId（`${pid}:${mutexName}`），非锁阻塞清为 null，供死锁/锁等待诊断观察。
  const mutexId = reason === 'MUTEX_WAIT' ? `${env.pcb.pid}:${String(argSnapshot.mutexName ?? '')}` : null;
  env.carrier.waitingMutexId = mutexId;
  // 调用内核 block 回调执行状态机迁移（UCB 会连带挂起宿主 KSE，纯 KSE 直接转 BLOCKED 并离核），返回 BLOCKED 告知解释器本次不动 pc。
  env.block(reason);
  return 'BLOCKED';
}

export function executeInstruction(ctx: ExecContext, call: SyscallInstr, env: SyscallContext): SyscallStepStatus {
  switch (call.op) {
    case 'OPEN': {
      // OPEN 为同步非阻塞调用：先上报 SYSCALL 监控事件，再为本进程分配 fd，成功后立即 ADVANCE 并写入 saveFdAs。
      env.emitSyscall('sys_open', false);
      const fd = env.devices.open(env.pcb, call.fileKey, false, env.tick);
      return advance(ctx, fd, call.saveFdAs);
    }
    case 'CLOSE': {
      env.emitSyscall('sys_close', false);
      // CLOSE 从局部变量解析 fd（缺失按 -1 走无效分支）；close 的布尔结果映射为 0（成功）或 -1（失败）。
      const fd = ctx.localVars.get(call.fdVar) ?? -1;
      const ok = env.devices.close(env.pcb, fd, env.tick);
      return advance(ctx, ok ? 0 : -1);
    }
    case 'LOCK': {
      env.emitSyscall('sys_lock', false);
      // LOCK 抢锁：成功则把锁键加入当前执行流持锁集合并返回 0；失败走 blockOnSyscall 挂起（MUTEX_WAIT），pc 原地保留以便醒来从 resumePc 继续。
      if (env.sync.lock(env.pcb.pid, call.mutexName, env.tag)) {
        heldSet(env).add(SyncIpc.mutexKey(env.pcb.pid, call.mutexName));
        return advance(ctx, 0);
      }
      return blockOnSyscall(ctx, env, 'MUTEX_WAIT', 'LOCK', { mutexName: call.mutexName });
    }
    case 'UNLOCK': {
      env.emitSyscall('sys_unlock', false);
      // UNLOCK 把合法性检查与所有权直接移交集中在 SyncIpc.unlock 内原子完成，避免外层分步操作锁表产生竞态。
      const result = env.sync.unlock(env.pcb.pid, call.mutexName, env.tag);
      if (!result) {
        // 非持有者 UNLOCK：拒绝、计数、锁状态不变、lastSyscallResult=-1 并推进 pc
        // 非持有者或孤儿锁解锁被拒：累加非法操作计数并返回 -1 正常推进 pc（解锁错误不阻塞调用者）。
        env.sync.invalidLockOpCount += 1;
        return advance(ctx, -1);
      }
      // 释放者从自己的持锁集合移除该锁（同时清载体冗余引用，兼容历史上 KSE 层也登记过的情形）。
      heldSet(env).delete(result.mutexId);
      env.carrier.heldMutexIds.delete(result.mutexId);
      // 锁已直接移交且保持 HELD：先通过 grantLockToTag 把锁键写入新持有者 heldMutexIds，再唤醒它并交付结果 0，严禁被唤醒者重抢锁。
      if (result.next !== null) {
        // 锁已移交并仍为 HELD：直接把 mutexId 加入新持有者的 heldMutexIds，不重抢
        env.grantLockToTag(result.next, result.mutexId);
        env.wake(result.next, 'LOCK', 0);
      }
      return advance(ctx, 0);
    }
    case 'SEM_WAIT': {
      env.emitSyscall('sys_sem_wait', false);
      // SEM_WAIT 有许可立即减 1 成功；无许可进入 SEM_WAIT 阻塞，醒来后直接交付许可不再重减 count。
      if (env.sync.semWait(env.pcb.pid, call.semName, env.tag)) return advance(ctx, 0);
      return blockOnSyscall(ctx, env, 'SEM_WAIT', 'SEM_WAIT', { semName: call.semName });
    }
    case 'SEM_POST': {
      env.emitSyscall('sys_sem_post', false);
      // SEM_POST 若弹出队首等待者，许可已在信号量内部直接移交（count 未增），因此唤醒只需写 pendingResult=0 并置 READY。
      const next = env.sync.semPost(env.pcb.pid, call.semName);
      if (next !== null) env.wake(next, 'SEM_WAIT', 0);
      return advance(ctx, 0);
    }
    case 'PUSH_Q': {
      env.emitSyscall('sys_queue_push', false);
      // PUSH_Q 读取待推送块号；memory.pushQueue 成功会把块所有权转给队列（持有者变为 QUEUE:queueName）。
      const blockId = ctx.localVars.get(call.varName) ?? 0;
      const result = env.memory.pushQueue(call.queueName, env.tag, blockId, env.tick);
      if (!result.ok) {
        // 推送失败不得清空原变量或改变块所有权
        // 推送失败绝不改变原变量值与块所有权：BUSY（如队列锁忙/容量忙）映射为 -16，其他失败返回 -1。
        return advance(ctx, result.reason === 'BUSY' ? -16 : -1);
      }
      // 推送成功后块已易主给队列，发送者原变量清零防止误用；若有接收等待者则弹出一个唤醒（仅通知有货，块仍归队列所有）。
      ctx.localVars.set(call.varName, 0);
      const waiter = env.sync.dequeueQueueWaiter(call.queueName);
      if (waiter !== undefined) {
        // 唤醒不转移块：holderTag 仍为 QUEUE:queueName，只写 pendingResult=null 并唤醒
        env.wake(waiter, 'POP_Q', null);
      }
      return advance(ctx, 0);
    }
    case 'POP_Q': {
      env.emitSyscall('sys_queue_pop', false);
      // POP_Q 首次尝试立即弹队列：OK 取 blockId，非 EMPTY 的非 OK 状态取 0，均立即写 saveAs 并 ADVANCE 返回。
      const result = env.memory.popQueueForReceiver(call.queueName, env.tag, env.pcb.pid, env.tick);
      if (result.status !== 'EMPTY') {
        const value = result.status === 'OK' ? result.blockId : 0;
        return advance(ctx, value, call.saveAs);
      }
      // 队列为空：先把 tag 挂入队列等待者 FIFO，再进入 QUEUE_WAIT 阻塞并把 saveResultAs 记入 pendingOp 供恢复收尾写回。
      env.sync.waitForQueue(call.queueName, env.tag);
      return blockOnSyscall(ctx, env, 'QUEUE_WAIT', 'POP_Q', { queueName: call.queueName }, call.saveAs);
    }
    case 'IO_READ':
      // IO_READ 与 SOCK 涉及设备、缓存、DMA 与网络事件调度，拆分到专用函数处理以保持主分派表清晰可读。
      return handleIoRead(ctx, call, env);
    case 'SOCK':
      return handleSocket(ctx, call, env);
    case 'FREE': {
      // 用户态 FREE：真正经 M.sysFree 校验与释放（解释器在收到 ADVANCE 后清变量，K 同时更新 lastSyscallResult）
      // FREE 必须经过 M.sysFree 完整所有权校验；blockId<=0 直接视为失败，成功返回 blockId 失败返回 0（解释器据结果清理局部变量）。
      const blockId = ctx.localVars.get(call.varName) ?? 0;
      let ok = false;
      if (blockId > 0) {
        ok = env.memory.sysFree(env.pcb.pid, env.carrier.kseId, env.ucb ? env.ucb.utid : null, blockId, env.tick);
      }
      return advance(ctx, ok ? blockId : 0);
    }
    case 'SPAWN_KLT':
    case 'SPAWN_ULT':
    case 'SPAWN_FIBER':
      // 三类派生系统调用统一上报 sys_spawn 事件，具体创建执行流与栈不足重试交由 Kernel 注入的 spawn 回调处理。
      env.emitSyscall('sys_spawn', false);
      return env.spawn(call);
    default:
      // 未知操作兜底返回 ADVANCE 放行，避免无法识别的指令导致解释器在同一 pc 无限空转。
      return 'ADVANCE';
  }
}

function handleIoRead(
  ctx: ExecContext,
  call: Extract<SyscallInstr, { op: 'IO_READ' }>,
  env: SyscallContext,
): SyscallStepStatus {
  // 上报 sys_read（透传 nonBlock 标志供监控画像识别非阻塞调用）；fd 不存在或非文件类型立即返回 -1。
  env.emitSyscall('sys_read', call.nonBlock ?? false);
  const fd = ctx.localVars.get(call.fdVar) ?? -1;
  const fdEntry = env.devices.getFd(env.pcb, fd);
  if (!fdEntry || fdEntry.kind !== 'FILE') {
    return advance(ctx, -1, call.saveResultAs);
  }
  const inodeId = fdEntry.targetId;
  // 获取本进程单调递增的读序号 readSeq：用于页号轮转与钉页千分比取模判定，保证不依赖时钟或随机源即可复现。
  const readSeq = env.devices.nextReadSeq(env.pcb.pid);
  // 工作集跨 512 个文件逻辑页循环（远大于常驻页缓存），避免固定前 16 页缓存满后永久命中不再触发磁盘阻塞
  // 工作集跨 512 个逻辑页循环（远大于页缓存常驻量）：防止永远读固定前十几页导致缓存满后 100% 命中、测不出磁盘阻塞。
  const pageIdx = readSeq % 512;
  // 钉页判定：指令显式指定 pinUserBuf 优先；未指定时由 Kernel 按场景 pinUserBufPermille 对 readSeq%1000 做确定性取模决定。
  const wantPin = call.pinUserBuf === true || (call.pinUserBuf === undefined && env.shouldPinRead(readSeq));

  // 先尝试钉住用户接收缓冲（成功才强制阻塞并提交磁盘 I/O）
  let pinnedBufBlockId = 0;
  let pinPfn = -1;
  if (wantPin) {
    // DMA 接收缓冲句柄优先取 userBufVar 对应局部变量，未提供或值 <=0 时回退使用 Kernel 为当前宿主维护的业务 DMA 暂存缓冲块。
    const explicitHandle = call.userBufVar !== undefined ? (ctx.localVars.get(call.userBufVar) ?? 0) : 0;
    const bufHandle = explicitHandle > 0 ? explicitHandle : env.getDmaUserBuf();
    // pinBufferForDma 成功后才记录钉住块号并解析其首物理片号 pinPfn（优先位置映射 pfns[0]，回退块记录 pfns[0]），供 IRQ1 精确解钉。
    if (bufHandle > 0 && env.memory.pinBufferForDma(bufHandle, env.tick)) {
      pinnedBufBlockId = bufHandle;
      const loc = env.memory.getBlockLocation(bufHandle);
      const block = env.memory.getBlock(bufHandle);
      pinPfn = loc ? (loc.pfns[0] ?? -1) : (block ? (block.pfns[0] ?? -1) : -1);
    }
  }

  // 钉住用户缓冲成功即强制走磁盘阻塞路径（forceBlocking=true）：模拟真实 DMA 必须等外设把数据搬进物理内存，即便页缓存已有副本也不走捷径。
  const forceBlocking = pinnedBufBlockId > 0;
  const cacheKey = `${inodeId}:${pageIdx}`;
  // 查询页缓存（内部刷新 lastAccessTick 供 LRU）；若缓存项指向的底层内核块已被释放则把 cacheBlockId 归零，防止引用悬空块。
  let cacheEntry = env.devices.lookupPageCache(inodeId, pageIdx, env.tick);
  let cacheBlockId = cacheEntry?.blockId ?? 0;
  if (cacheBlockId > 0) {
    const existingBlock = env.memory.getBlock(cacheBlockId);
    if (!existingBlock || existingBlock.freed) {
      cacheBlockId = 0;
    }
  }

  // 缓存命中快路径：未强制钉页、条目存在、已就绪（ready!==false）且底层块有效时直接返回读取字节数，不阻塞也不提交磁盘 I/O。
  if (!forceBlocking && cacheEntry && cacheEntry.ready !== false && cacheBlockId > 0) {
    // 页缓存命中 READY 且非 pin 强制路径：直接返回字节数，不阻塞
    return advance(ctx, Math.max(1, call.size), call.saveResultAs);
  }

  // 非阻塞读缓存未命中：立即返回 -11（EAGAIN）并 ADVANCE，不分配页缓存锚点块、不提交磁盘请求。
  if (!forceBlocking && call.nonBlock) {
    // 非阻塞未命中：直接 EAGAIN (-11)，不分配缓存块、不提交磁盘 I/O
    return advance(ctx, -11, call.saveResultAs);
  }

  // 阻塞（或 pin 强制阻塞）路径：确保页缓存内核锚点块存在
  // 阻塞路径确保页缓存锚点块存在：经 sysAlloc 分配 4096 字节、内核持有（isKernelOwned=true）、绑定 INODE_CACHE 锚点的 KERNEL_BUFFER 块。
  if (cacheBlockId === 0) {
    const outcome = env.memory.sysAlloc({
      pid: env.pcb.pid,
      kseId: env.carrier.kseId,
      creatorUtid: null,
      sizeBytes: 4096,
      isShared: false,
      isKernelOwned: true,
      isKernelStack: false,
      channel: 'KERNEL_BUFFER',
      allocSiteId: 'kernel_page_cache@inode_page',
      anchor: { kind: 'INODE_CACHE', targetId: inodeId },
      tick: env.tick,
    });
    if (!outcome.ok) {
      // 锚点块分配失败（内存不足）返回 -11 前必须先调 completeDmaIo 解钉已钉住的用户缓冲，避免失败路径泄漏 DMA pin 计数。
      if (pinnedBufBlockId > 0) env.memory.completeDmaIo(pinnedBufBlockId, pinPfn, env.tick);
      return advance(ctx, -11, call.saveResultAs);
    }
    cacheBlockId = outcome.blockId;
    // 新建缓存块后登记 pageCache 索引（初始 ready=false）：后续对同 inode+page 的请求能发现该在途锚点，不会重复建块。
    cacheEntry = env.devices.ensurePageCacheEntry(inodeId, pageIdx, cacheBlockId, env.tick);
  }

  // 磁盘延迟公式：基础耗时 24 + 6*页数 tick，再按场景 getDiskLatencyPermille() 缩放并四舍五入（最少 1 tick），千分比 1000 代表基准 1.0 倍延迟。
  const pages = Math.max(1, Math.ceil(call.size / 4096));
  const baseTicks = 24 + 6 * pages;
  const latencyTicks = Math.max(1, Math.round(baseTicks * env.getDiskLatencyPermille() / 1000));
  // 把请求连同到期 tick、execTag、钉页句柄/物理片号、页缓存键与缓存块号一并入磁盘队列：IRQ1 到期时凭这些字段精确解钉、置就绪和唤醒。
  env.devices.submitDiskRead({
    pid: env.pcb.pid,
    kseId: env.carrier.kseId,
    utid: env.ucb?.utid ?? null,
    execTag: env.tag,
    inodeId,
    pageIdx,
    sizeBytes: Math.max(1, call.size),
    submitTick: env.tick,
    finishTick: env.tick + latencyTicks,
    pinnedBufBlockId,
    pinPfn,
    pageCacheBlockId: cacheBlockId,
    pageCacheKey: cacheKey,
    saveResultAs: call.saveResultAs,
  });

  // 进入 DISK_IO 阻塞并快照 fd 与 size 参数，pc 保持不动；待 IRQ1 写入 pendingResult 后由 resumeBlockedCall 完成交付。
  return blockOnSyscall(ctx, env, 'DISK_IO', 'IO_READ', { fd, size: call.size }, call.saveResultAs);
}

function handleSocket(
  ctx: ExecContext,
  call: Extract<SyscallInstr, { op: 'SOCK' }>,
  env: SyscallContext,
): SyscallStepStatus {
  env.emitSyscall('sys_socket', call.nonBlock ?? false);
  // 先尝试设备层立即路径；immediate=true 表示当前调用无需进入网络等待，直接按返回结果收尾。
  const res = env.devices.socket(env.pcb, call, env.tick);
  if (res.immediate) {
    // 立即路径写回规则：有附带 fd 先写 saveFdAs；ACCEPT 成功的新连接 fd 在 res.result 中，需覆盖到 saveFdAs（ACCEPT 失败时保留负错误码不覆盖 fd）。
    if (res.fd !== undefined && call.saveFdAs !== undefined) {
      ctx.localVars.set(call.saveFdAs, res.fd);
    }
    if (call.action === 'ACCEPT' && res.result < 0) {
      return advance(ctx, res.result, call.saveResultAs);
    }
    if (call.action === 'ACCEPT' && call.saveFdAs !== undefined) {
      ctx.localVars.set(call.saveFdAs, res.result);
    }
    // CLOSE 不把结果写入 saveResultAs（避免把关闭状态码写进业务结果变量），其余立即动作正常写 saveResultAs 并返回 result。
    return advance(ctx, res.result, call.action === 'CLOSE' ? undefined : call.saveResultAs);
  }
  const wait = res.netWait;
  // 防御兜底：非立即路径却未返回 netWait 参数时返回 -11 立即放行，杜绝没有对应网络事件触发的永久挂起。
  if (!wait) return advance(ctx, -11, call.saveResultAs);
  // 提交网络事件到 netEvents（指定 finishTick、ACCEPT/RECV 类型、字节数与结果变量名），等待 IRQ2 到期后由 Kernel 完成交付与唤醒。
  env.devices.submitNetEvent({
    finishTick: env.tick + wait.delayTicks,
    execTag: env.tag,
    pid: env.pcb.pid,
    kind: wait.kind,
    bytes: wait.bytes,
    listenTarget: wait.listenTarget,
    nonBlock: call.nonBlock ?? false,
    kseId: env.carrier.kseId,
    saveResultAs: call.saveResultAs,
    saveFdAs: call.saveFdAs,
  });
  // 进入 NET_POLL 阻塞：argSnapshot 记录 action 与 saveFdAs（未指定记 null），恢复收尾时若 saveFdAs 为字符串会把交付的 fd 写进该变量。
  return blockOnSyscall(
    ctx, env, 'NET_POLL', 'SOCK',
    { action: call.action, saveFdAs: call.saveFdAs ?? null },
    call.saveResultAs,
  );
}

/**
 * §3.5.1 恢复收尾：只消费唤醒时已写入的 pendingResult 或在此刻现场弹一次队列，
 * 绝不重执行原阻塞 syscall、不重抢锁、不重减 count。
 */
export function resumeBlockedCall(ctx: ExecContext, env: SyscallContext): SyscallStepStatus {
  // 恢复收尾入口守卫：仅当 pendingOp 是 BLOCKING_SYSCALL 时才执行恢复，否则直接返回 ADVANCE 让调用方按普通指令处理。
  const op = ctx.pendingOp;
  if (!op || op.kind !== 'BLOCKING_SYSCALL') return 'ADVANCE';

  if (op.syscallName === 'POP_Q') {
    // POP_Q 特殊恢复语义：唤醒不代表块已到手（所有权没随唤醒转移），必须在此刻现场真弹一次队列，绝不重发整个原始 syscall。
    const queueName = String(op.argSnapshot.queueName ?? '');
    const result = env.memory.popQueueForReceiver(queueName, env.tag, env.pcb.pid, env.tick);
    // 队列被抢空再挂起：重新挂回等待者队尾并 block(QUEUE_WAIT)；刻意不清 pendingOp、不动 pc/localVars、不清 blockedOnBehalfOfUtid，保留完整现场。
    if (result.status === 'EMPTY') {
      // 唤醒后队列被抢空：再挂回队尾且不重复 push；pendingOp、pc、localVars[saveAs]、
      // blockedOnBehalfOfUtid 全部保持原样
      env.sync.waitForQueue(queueName, env.tag);
      env.block('QUEUE_WAIT');
      return 'BLOCKED';
    }
    // 成功弹到块则取 blockId（块所有权已由 popQueueForReceiver 转给本接收者），异常状态兜底为 0；写入 lastSyscallResult 与 saveResultAs。
    const value = result.status === 'OK' ? result.blockId : 0;
    ctx.lastSyscallResult = value;
    if (op.saveResultAs !== undefined) ctx.localVars.set(op.saveResultAs, value);
  } else {
    // 结果交付类（IO_READ / SOCK / LOCK / SEM_WAIT）：已在内核唤醒点取得锁/许可或结果
    // 结果交付类（IO_READ/SOCK/LOCK/SEM_WAIT）：直接消费唤醒时写入的 pendingResult（缺省 0），绝不重抢锁、重减信号量或重发 I/O。
    const value = op.pendingResult ?? 0;
    ctx.lastSyscallResult = value;
    if (op.saveResultAs !== undefined) ctx.localVars.set(op.saveResultAs, value);
    // SOCK 阻塞调用若记录了 saveFdAs（如阻塞 ACCEPT 获得的新连接 fd），除 lastSyscallResult 外还需同步写入该 fd 目标变量。
    if (op.syscallName === 'SOCK') {
      const fdVarName = op.argSnapshot['saveFdAs'];
      if (typeof fdVarName === 'string') ctx.localVars.set(fdVarName, value);
    }
  }

  // 统一收尾末尾
  // 统一收尾铁律顺序：先清 pendingOp、再跳 pc=resumePc（唯一推进 pc 的位置）、最后才解除宿主 blockedOnBehalfOfUtid 代理标记。
  ctx.pendingOp = null;
  ctx.pc = op.resumePc;
  // 只有宿主确实在替当前 UCB 代理阻塞时才清标记，且放在最后一步——保证上面 POP_Q 抢空重挂时该标记原样保留，其他 UCB 不会插队。
  if (env.ucb && env.carrier.blockedOnBehalfOfUtid === env.ucb.utid) {
    env.carrier.blockedOnBehalfOfUtid = null;
  }
  return 'ADVANCE';
}
