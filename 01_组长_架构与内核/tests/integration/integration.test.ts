import { describe, expect, it } from 'vitest';
import { Kernel } from '../../src/core/kernel';
import { runBatch } from '../../src/world/batch_entry';
import type { ScenarioId } from '../../../04_成员_设备世界与可视化/src/world/scenario_types';

describe('集成测试：调度、阻塞恢复、锁与 IPC（v2.5.5 严格对齐）', () => {
  it('解锁直接移交给 ULT 并收尾后再清零宿主 blockedOnBehalfOfUtid', () => {
    const kernel = new Kernel({ cpuCount: 1, totalFrames: 256, backgroundDaemons: false });
    kernel.createProcess('shared_proc', 1);
    kernel.loadScript('lock_m', [{ op: 'LOCK', mutexName: 'm' }]);
    kernel.loadScript('unlock_m', [{ op: 'UNLOCK', mutexName: 'm' }]);
    const ownerKseId = kernel.createKlt(1, 'lock_m');
    const ownerExec = kernel.threads.getKse(ownerKseId)!.execContext;
    expect(kernel.stepContext(ownerExec, 1, ownerKseId, null)).toBe('ADVANCE');

    // 同一进程 pid=1 内的独立 KSE 作为 ULT 宿主（互斥键同为 1:m，手动 stepContext 驱动）
    const hostKseId = kernel.createKlt(1, 'lock_m');
    const carrier = kernel.threads.getKse(hostKseId)!;
    const waiterUtid = kernel.createUlt(1, hostKseId, 'lock_m');
    const siblingUtid = kernel.createUlt(1, hostKseId, 'lock_m');
    const waiter = kernel.threads.getUcb(waiterUtid)!;
    const sibling = kernel.threads.getUcb(siblingUtid)!;

    expect(kernel.stepContext(waiter.execContext, 1, hostKseId, waiterUtid)).toBe('BLOCKED');
    expect(kernel.stepContext(sibling.execContext, 1, hostKseId, siblingUtid)).toBe('BLOCKED');
    expect(carrier.state).toBe('BLOCKED');
    expect(carrier.blockReason).toBe('MUTEX_WAIT');
    expect(carrier.blockedOnBehalfOfUtid).toBe(waiterUtid);
    expect(carrier.execContext.pendingOp).toBeNull();

    // 持有者解锁：直接移交队首（保持 HELD、mutexId 加入新持有者一次、pendingResult=0 已写）
    ownerExec.currentFunc = 'unlock_m';
    ownerExec.pc = 0;
    expect(kernel.stepContext(ownerExec, 1, ownerKseId, null)).toBe('ADVANCE');
    const mutex = kernel.sync.getMutex('1:m')!;
    expect(mutex.state).toBe('HELD');
    expect(mutex.ownerTag).toBe(`1:u${waiterUtid}`);
    expect(waiter.heldMutexIds.has('1:m')).toBe(true);
    expect(waiter.execContext.pendingOp).toMatchObject({ syscallName: 'LOCK', pendingResult: 0 });
    expect(waiter.state).toBe('READY');

    // 收尾前：pc 未推进、宿主 blockedOnBehalfOfUtid 仍在；收尾后推进一次并清零
    expect(waiter.execContext.pc).toBe(0);
    expect(carrier.blockedOnBehalfOfUtid).toBe(waiterUtid);
    expect(kernel.stepContext(waiter.execContext, 1, hostKseId, waiterUtid)).toBe('ADVANCE');
    expect(waiter.execContext.pc).toBe(1);
    expect(waiter.execContext.pendingOp).toBeNull();
    expect(carrier.blockedOnBehalfOfUtid).toBeNull();
    expect([...waiter.heldMutexIds].filter((m) => m === '1:m')).toHaveLength(1);

    // 移交后锁仍 HELD 在被移交者手上：它退出会置 ORPHANED，而非转给排队者
    kernel.terminateUcb(waiterUtid);
    expect(kernel.sync.getMutex('1:m')?.state).toBe('ORPHANED');
  });

  it('非持有者 UNLOCK 被拒、合法 UNLOCK 按 FIFO 移交且不改变 HELD 态', () => {
    const kernel = new Kernel({ cpuCount: 1, totalFrames: 256, backgroundDaemons: false });
    const pcbA = kernel.createProcess('a', 10, 5, { pureCarrier: true });
    const carrierA = pcbA.kseIds[0]!;
    const ownerKlt = kernel.createKlt(10, 'm1_lock');
    const intruderKlt = kernel.createKlt(10, 'm1_unlock');
    kernel.loadScript('m1_lock', [{ op: 'LOCK', mutexName: 'm' }]);
    kernel.loadScript('m1_unlock', [{ op: 'UNLOCK', mutexName: 'm' }]);
    kernel.threads.getKse(ownerKlt)!.execContext.currentFunc = 'm1_lock';

    expect(kernel.stepContext(kernel.threads.getKse(ownerKlt)!.execContext, 10, ownerKlt, null)).toBe('ADVANCE');
    const invalidBefore = kernel.getMetricsSnapshot().invalidLockOpCount;
    const intruderExec = kernel.threads.getKse(intruderKlt)!.execContext;
    const intruderPc = intruderExec.pc;
    expect(kernel.stepContext(intruderExec, 10, intruderKlt, null)).toBe('ADVANCE');
    expect(kernel.getMetricsSnapshot().invalidLockOpCount).toBe(invalidBefore + 1);
    expect(intruderExec.lastSyscallResult).toBe(-1);
    expect(intruderExec.pc).toBe(intruderPc + 1);
    expect(kernel.sync.getMutex('10:m')?.state).toBe('HELD');

    // ULT 等待者排队 -> owner 解锁直接移交、保持 HELD 并把 mutexId 加入 UCB heldMutexIds
    const ucbId = kernel.createUlt(10, carrierA, 'm1_lock');
    const ucb = kernel.threads.getUcb(ucbId)!;
    const carrier = kernel.threads.getKse(carrierA)!;
    expect(kernel.stepContext(ucb.execContext, 10, carrierA, ucbId)).toBe('BLOCKED');
    expect(carrier.blockedOnBehalfOfUtid).toBe(ucbId);

    kernel.threads.getKse(ownerKlt)!.execContext.currentFunc = 'm1_unlock';
    kernel.threads.getKse(ownerKlt)!.execContext.pc = 0;
    expect(kernel.stepContext(kernel.threads.getKse(ownerKlt)!.execContext, 10, ownerKlt, null)).toBe('ADVANCE');
    expect(kernel.sync.getMutex('10:m')?.state).toBe('HELD');
    expect(kernel.sync.getMutex('10:m')?.ownerTag).toBe(`10:u${ucbId}`);
    expect(ucb.heldMutexIds.has('10:m')).toBe(true);
    expect(kernel.stepContext(ucb.execContext, 10, carrierA, ucbId)).toBe('ADVANCE');
    expect(carrier.blockedOnBehalfOfUtid).toBeNull();
    expect(ucb.execContext.pc).toBe(1);
  });

  it('SEM_POST 按 FIFO 直接移交许可并唤醒队列首等待者', () => {
    const kernel = new Kernel({ cpuCount: 1, totalFrames: 256, backgroundDaemons: false });
    const owner = kernel.createProcess('owner', 1, 5, { pureCarrier: true });
    const posterId = owner.kseIds[0]!;
    const firstId = kernel.createKlt(1, 'wait_s');
    const secondId = kernel.createKlt(1, 'wait_s');
    const newcomerId = kernel.createKlt(1, 'wait_s');
    kernel.loadScript('wait_s', [{ op: 'SEM_WAIT', semName: 's' }]);
    kernel.loadScript('post_s', [{ op: 'SEM_POST', semName: 's' }]);
    kernel.threads.getKse(posterId)!.execContext.currentFunc = 'post_s';

    const first = kernel.threads.getKse(firstId)!;
    const second = kernel.threads.getKse(secondId)!;
    const newcomer = kernel.threads.getKse(newcomerId)!;
    expect(kernel.stepContext(first.execContext, 1, firstId, null)).toBe('BLOCKED');
    expect(kernel.stepContext(second.execContext, 1, secondId, null)).toBe('BLOCKED');
    expect(first.blockReason).toBe('SEM_WAIT');

    const posterExec = kernel.threads.getKse(posterId)!.execContext;
    expect(kernel.stepContext(posterExec, 1, posterId, null)).toBe('ADVANCE');
    expect(first.state).toBe('READY');
    expect(first.execContext.pendingOp).toMatchObject({ syscallName: 'SEM_WAIT', pendingResult: 0, resumePc: 1 });
    expect(second.state).toBe('BLOCKED');
    expect(kernel.stepContext(newcomer.execContext, 1, newcomerId, null)).toBe('BLOCKED');

    expect(kernel.stepContext(first.execContext, 1, firstId, null)).toBe('ADVANCE');
    expect(kernel.sync.semaphores.get('1:s')?.count).toBe(0);

    posterExec.pc = 0;
    expect(kernel.stepContext(posterExec, 1, posterId, null)).toBe('ADVANCE');
    expect(second.state).toBe('READY');
    expect(newcomer.state).toBe('BLOCKED');
  });

  it('POP_Q 唤醒不转移块所有权，恢复收尾现场弹一次并写入 saveAs', () => {
    const kernel = new Kernel({ cpuCount: 2, totalFrames: 256, backgroundDaemons: false });
    const hostPcb = kernel.createProcess('host', 5, 5, { pureCarrier: true });
    const carrierId = hostPcb.kseIds[0]!;
    const carrier = kernel.threads.getKse(carrierId)!;
    const producerId = kernel.createKlt(5, 'producer_push');
    const producer = kernel.threads.getKse(producerId)!;

    kernel.loadScript('ult_pop_once', [{ op: 'POP_Q', queueName: 'q', saveAs: 'out' }]);
    kernel.loadScript('producer_push', [
      { op: 'MALLOC', size: 512, saveAs: 'buf' },
      { op: 'PUSH_Q', queueName: 'q', varName: 'buf' },
    ]);
    const waiterUtid = kernel.createUlt(5, carrierId, 'ult_pop_once');
    const waiter = kernel.threads.getUcb(waiterUtid)!;
    const holderBaseCount = kernel.memory.getHolderBlockCount(`5:u${waiterUtid}`);

    waiter.execContext.localVars.set('out', 99);
    expect(kernel.stepContext(waiter.execContext, 5, carrierId, waiterUtid)).toBe('BLOCKED');
    const pending = waiter.execContext.pendingOp;
    if (!pending || pending.kind !== 'BLOCKING_SYSCALL') throw new Error('POP_Q 挂起类型错误');
    expect(pending).toMatchObject({
      kind: 'BLOCKING_SYSCALL', syscallName: 'POP_Q', pendingResult: null, resumePc: 1, saveResultAs: 'out',
    });
    expect(waiter.execContext.pc).toBe(0);
    expect(waiter.execContext.localVars.get('out')).toBe(99);
    expect(carrier.blockReason).toBe('QUEUE_WAIT');
    expect(carrier.blockedOnBehalfOfUtid).toBe(waiterUtid);

    // 生产者分配并 PUSH：队列里已有等待者，但 PUSH 唤醒本身不移交块
    kernel.stepContext(producer.execContext, 5, producerId, null);
    const blockId = producer.execContext.localVars.get('buf')!;
    expect(blockId).toBeGreaterThan(0);
    kernel.stepContext(producer.execContext, 5, producerId, null);
    expect(kernel.memory.getBlock(blockId)?.handleHolders).toEqual(new Set(['QUEUE:q']));
    expect(waiter.state).toBe('READY');
    expect(carrier.state).toBe('READY');
    expect(carrier.blockedOnBehalfOfUtid).toBe(waiterUtid); // 唤醒后未收尾仍保留
    expect(waiter.execContext.pendingOp).toBe(pending); // 唤醒不清 pendingOp
    expect(pending.pendingResult).toBeNull(); // POP_Q 保持 null 不写块句柄

    // 外部竞争者把块抢走：收尾弹空 -> 同一 pendingOp 原地重挂回队列、pc/localVars/宿主标记全保留
    const thiefId = kernel.createKlt(5, 'thief_pop');
    kernel.loadScript('thief_pop', [{ op: 'POP_Q', queueName: 'q', saveAs: 'stolen' }]);
    const thief = kernel.threads.getKse(thiefId)!;
    expect(kernel.stepContext(thief.execContext, 5, thiefId, null)).toBe('ADVANCE');
    expect(thief.execContext.localVars.get('stolen')).toBe(blockId);

    expect(kernel.stepContext(waiter.execContext, 5, carrierId, waiterUtid)).toBe('BLOCKED');
    expect(waiter.execContext.pendingOp).toBe(pending);
    expect(waiter.execContext.pc).toBe(0);
    expect(waiter.execContext.localVars.get('out')).toBe(99);
    expect(carrier.state).toBe('BLOCKED');
    expect(carrier.blockReason).toBe('QUEUE_WAIT');
    expect(carrier.blockedOnBehalfOfUtid).toBe(waiterUtid);
    expect(kernel.sync.queueWaiters.get('q')).toEqual([`5:u${waiterUtid}`]); // 只挂一次不重复

    // 再次有块入队：唤醒后由恢复收尾唯一弹队列一次并写入 saveAs、更新 holderTag/holderBlocks
    producer.execContext.pc = 0;
    kernel.stepContext(producer.execContext, 5, producerId, null);
    const secondBlockId = producer.execContext.localVars.get('buf')!;
    kernel.stepContext(producer.execContext, 5, producerId, null);
    expect(secondBlockId).toBeGreaterThan(0);
    expect(kernel.sync.queueWaiters.get('q') ?? []).toEqual([]); // 弹队首恰好一次

    expect(kernel.stepContext(waiter.execContext, 5, carrierId, waiterUtid)).toBe('ADVANCE');
    expect(waiter.execContext.pendingOp).toBeNull();
    expect(waiter.execContext.pc).toBe(1);
    expect(waiter.execContext.localVars.get('out')).toBe(secondBlockId);
    expect(waiter.execContext.lastSyscallResult).toBe(secondBlockId);
    expect(carrier.blockedOnBehalfOfUtid).toBeNull(); // 收尾末尾才清零
    expect(kernel.memory.getBlock(secondBlockId)?.handleHolders).toEqual(new Set([`5:u${waiterUtid}`]));
    expect(kernel.memory.getHolderBlockCount(`5:u${waiterUtid}`)).toBe(holderBaseCount + 1);
  });

  it('test_blocking_syscall_resume_once', () => {
    // ① ULT IO_READ 唤醒后未调度期间 pendingResult 已写而 pc/saveAs 未变且宿主保留 blockedOnBehalfOfUtid；
    // ② LOCK/SEM_WAIT 恢复不重抢/不重减且宿主标记在收尾末尾清零；③ POP_Q 由前一个用例充分覆盖。
    const kernel = new Kernel({
      cpuCount: 1, totalFrames: 256, backgroundDaemons: false, schedulerAlgorithm: 'PRIORITY',
    });
    const ioHostPcb = kernel.createProcess('io_proc', 60, 8, { pureCarrier: true });
    const hostKseId = ioHostPcb.kseIds[0]!;
    const host = kernel.threads.getKse(hostKseId)!;
    host.priority = 8;
    host.kernelDebtTicks = 0;

    kernel.loadScript('io_once_ult', [
      { op: 'OPEN', fileKey: 'io_once_file', saveFdAs: 'fd' },
      { op: 'IO_READ', fdVar: 'fd', size: 512, saveResultAs: 'bytes' },
      { op: 'TOUCH', varName: 'after' },
    ]);
    const ioUtid = kernel.createUlt(60, hostKseId, 'io_once_ult');
    const ioUcb = kernel.threads.getUcb(ioUtid)!;
    ioUcb.priority = 8;

    // 高优先级纯计算 hog（priority 0，持续循环不休眠）：一旦唤醒便独占单核 CPU，阻止低优先级宿主获得调度
    kernel.loadScript('hog_loop', [{ op: 'LOOP', times: 100000, body: [{ op: 'TOUCH', varName: 'h' }] }]);
    const hogId = kernel.createKlt(60, 'hog_loop');
    const hogKse = kernel.threads.getKse(hogId)!;
    hogKse.priority = 0;
    // hog 先不运行（置 SLEEP），先让宿主 UCB 跑到 DISK_IO 阻塞
    hogKse.state = 'BLOCKED';
    hogKse.blockReason = 'SLEEP';
    hogKse.blockUntilTick = kernel.tick + 5000;
    kernel.scheduler.removeFromCpu(hogKse.kseId);

    let reachedDisk = false;
    for (let i = 0; i < 80; i += 1) {
      kernel.step(1);
      if (host.state === 'BLOCKED' && host.blockReason === 'DISK_IO') { reachedDisk = true; break; }
    }
    expect(reachedDisk).toBe(true);
    expect(ioUcb.execContext.pc).toBe(1);
    expect(host.blockedOnBehalfOfUtid).toBe(ioUtid);

    // 唤醒 priority=0 的 hog 抢占单核：IRQ1 唤醒宿主后 hog 仍霸占 CPU，使恢复前窗口确定性地暴露出来
    kernel.scheduler.wake(hogKse);
    hogKse.execContext.currentFunc = 'hog_loop';
    hogKse.execContext.pc = 0;
    const irqBefore = kernel.getMetricsSnapshot().interruptCount;
    let observedWindow = false;
    for (let i = 0; i < 45; i += 1) {
      kernel.step(1);
      if (kernel.getMetricsSnapshot().interruptCount > irqBefore) {
        observedWindow = true;
        expect(ioUcb.state).toBe('READY');
        expect(host.state).toBe('READY');
        expect(host.blockedOnBehalfOfUtid).toBe(ioUtid); // 恢复前保留宿主标记
        const pendingOp = ioUcb.execContext.pendingOp;
        if (!pendingOp || pendingOp.kind !== 'BLOCKING_SYSCALL') throw new Error('IO_READ 挂起类型错误');
        expect(pendingOp).toMatchObject({ syscallName: 'IO_READ', resumePc: 2 });
        expect(pendingOp.pendingResult).toBe(512); // 结果已交付
        expect(ioUcb.execContext.pc).toBe(1); // pc 未推进
        expect(ioUcb.execContext.localVars.get('bytes')).toBeUndefined(); // saveAs 未写
        break;
      }
    }
    expect(observedWindow).toBe(true);

    // 暂停 hog（改其 state 为 SLEEP 并移出调度）让宿主获得预算执行收尾恰好一次
    kernel.scheduler.removeFromCpu(hogKse.kseId);
    hogKse.state = 'BLOCKED';
    hogKse.blockReason = 'SLEEP';
    hogKse.blockUntilTick = kernel.tick + 5000;
    expect(kernel.stepContext(ioUcb.execContext, 60, hostKseId, ioUtid)).toBe('ADVANCE');
    expect(ioUcb.execContext.localVars.get('bytes')).toBe(512);
    expect(ioUcb.execContext.pc).toBe(2);
    expect(ioUcb.execContext.pendingOp).toBeNull();
    expect(host.blockedOnBehalfOfUtid).toBeNull();
    // 下一步执行第 3 条指令（TOUCH）而非重执行 IO_READ
    expect(kernel.stepContext(ioUcb.execContext, 60, hostKseId, ioUtid)).toBe('ADVANCE');
    expect(ioUcb.execContext.pc).toBe(3);
    expect(kernel.sync.invalidLockOpCount).toBe(0);

    // ② SEM_WAIT 不重减验证
    kernel.loadScript('sem_w_once', [{ op: 'SEM_WAIT', semName: 'sem_one' }]);
    kernel.loadScript('sem_p_once', [{ op: 'SEM_POST', semName: 'sem_one' }]);
    const takerId = kernel.createKlt(60, 'sem_w_once');
    const giverId = kernel.createKlt(60, 'sem_p_once');
    const taker = kernel.threads.getKse(takerId)!;
    const giver = kernel.threads.getKse(giverId)!;
    expect(kernel.stepContext(taker.execContext, 60, takerId, null)).toBe('BLOCKED');
    expect(kernel.stepContext(giver.execContext, 60, giverId, null)).toBe('ADVANCE');
    expect(kernel.sync.semaphores.get('60:sem_one')?.count).toBe(0);
    expect(kernel.stepContext(taker.execContext, 60, takerId, null)).toBe('ADVANCE');
    expect(kernel.sync.semaphores.get('60:sem_one')?.count).toBe(0); // 收尾不重复减
    expect(taker.execContext.pc).toBe(1);
  });

  it('test_pcb_state_derivation_and_orphan_lock', () => {
    const kernel = new Kernel({ cpuCount: 4, totalFrames: 256, backgroundDaemons: false });

    // 1) 线程 1 持锁时线程 2 退出不误报孤儿锁；非持有者 UNLOCK 计 invalidLockOpCount 且不改锁
    const pcbC = kernel.createProcess('proc_c', 300);
    const t1Id = kernel.createKlt(300, 'c_lock');
    const t2Id = kernel.createKlt(300, 'c_unlock');
    const t3Id = kernel.createKlt(300, 'c_lock'); // 将阻塞成为等待者
    kernel.loadScript('c_lock', [{ op: 'LOCK', mutexName: 'm' }]);
    kernel.loadScript('c_unlock', [{ op: 'UNLOCK', mutexName: 'm' }]);
    const t1 = kernel.threads.getKse(t1Id)!;
    const t2 = kernel.threads.getKse(t2Id)!;
    const t3 = kernel.threads.getKse(t3Id)!;

    expect(kernel.stepContext(t1.execContext, 300, t1Id, null)).toBe('ADVANCE');
    expect(kernel.stepContext(t3.execContext, 300, t3Id, null)).toBe('BLOCKED'); // 入 waitQueue
    const orphanBefore = kernel.getMetricsSnapshot().abnormalLockExitCount;
    kernel.terminateKse(t2Id); // 未持锁线程退出
    expect(kernel.getMetricsSnapshot().abnormalLockExitCount).toBe(orphanBefore);
    expect(kernel.sync.getMutex('300:m')?.state).toBe('HELD');
    expect(kernel.sync.getMutex('300:m')?.ownerTag).toBe(`300:${t1Id}`);

    // 再建一个非持有者执行 UNLOCK 验证拒绝路径
    const tBadId = kernel.createKlt(300, 'c_unlock');
    const tBad = kernel.threads.getKse(tBadId)!;
    const invalidBefore = kernel.getMetricsSnapshot().invalidLockOpCount;
    expect(kernel.stepContext(tBad.execContext, 300, tBadId, null)).toBe('ADVANCE');
    expect(kernel.getMetricsSnapshot().invalidLockOpCount).toBe(invalidBefore + 1);
    expect(tBad.execContext.lastSyscallResult).toBe(-1);
    expect(kernel.sync.getMutex('300:m')?.state).toBe('HELD');

    // 2) KSE 持锁退出：锁置 ORPHANED、ownerTag=null、等待者继续阻塞不唤醒、abnormalLockExitCount 增加
    kernel.terminateKse(t1Id);
    const orphanMutex = kernel.sync.getMutex('300:m')!;
    expect(orphanMutex.state).toBe('ORPHANED');
    expect(orphanMutex.ownerTag).toBeNull();
    expect(t3.state).toBe('BLOCKED'); // 等待者继续阻塞不被唤醒
    expect(kernel.getMetricsSnapshot().abnormalLockExitCount).toBe(orphanBefore + 1);

    // 3) UCB 持锁退出同样置 ORPHANED 并计数
    const hostPcb = kernel.createProcess('ucb_host', 310, 5, { pureCarrier: true });
    const carrierId = hostPcb.kseIds[0]!;
    const ultId = kernel.createUlt(310, carrierId, 'ucb_lock');
    kernel.loadScript('ucb_lock', [{ op: 'LOCK', mutexName: 'ul' }]);
    const ucb = kernel.threads.getUcb(ultId)!;
    expect(kernel.stepContext(ucb.execContext, 310, carrierId, ultId)).toBe('ADVANCE');
    expect(ucb.heldMutexIds.size).toBe(1);
    const orphanBeforeUcb = kernel.getMetricsSnapshot().abnormalLockExitCount;
    kernel.terminateUcb(ultId);
    expect(kernel.sync.getMutex('310:ul')?.state).toBe('ORPHANED');
    expect(kernel.getMetricsSnapshot().abnormalLockExitCount).toBe(orphanBeforeUcb + 1);

    // 4) SEM_WAIT 阻塞原因精确为 SEM_WAIT
    kernel.loadScript('sem_block_c', [{ op: 'SEM_WAIT', semName: 'empty_sem' }]);
    const semKseId = kernel.createKlt(300, 'sem_block_c');
    const semKse = kernel.threads.getKse(semKseId)!;
    expect(kernel.stepContext(semKse.execContext, 300, semKseId, null)).toBe('BLOCKED');
    expect(semKse.state).toBe('BLOCKED');
    expect(semKse.blockReason).toBe('SEM_WAIT');

    // 5) 进程 A 退出不影响进程 B 同名锁（键 ${pid}:${name} 隔离，只删 ${pid}: 前缀表项）
    const pcbB = kernel.createProcess('proc_b', 200);
    const bKltId = kernel.createKlt(200, 'b_lock');
    kernel.loadScript('b_lock', [{ op: 'LOCK', mutexName: 'm' }]);
    const bKlt = kernel.threads.getKse(bKltId)!;
    expect(kernel.stepContext(bKlt.execContext, 200, bKltId, null)).toBe('ADVANCE');
    expect(kernel.sync.getMutex('200:m')?.state).toBe('HELD');
    kernel.terminateProcess(300);
    expect(kernel.processes.get(300)!.state).toBe('TERMINATED');
    expect(kernel.sync.getMutex('300:m')).toBeUndefined();
    expect(kernel.sync.getMutex('300:empty_sem')).toBeUndefined();
    expect(kernel.sync.getMutex('200:m')?.state).toBe('HELD');
    expect(kernel.sync.getMutex('200:m')?.ownerTag).toBe(`200:${bKltId}`);
    void pcbB;

    // 6) PCB.state 派生优先级：RUNNING > READY > NEW > BLOCKED > TERMINATED；退出且僵尸页表时恒为 TERMINATED
    expect(kernel.processes.deriveState(200, ['BLOCKED', 'READY', 'RUNNING'], kernel.tick)).toBe('RUNNING');
    expect(kernel.processes.deriveState(200, ['BLOCKED', 'READY'], kernel.tick)).toBe('READY');
    expect(kernel.processes.deriveState(200, ['BLOCKED', 'NEW', 'TERMINATED'], kernel.tick)).toBe('NEW');
    expect(kernel.processes.deriveState(200, ['BLOCKED', 'TERMINATED'], kernel.tick)).toBe('BLOCKED');
    expect(kernel.processes.deriveState(200, ['TERMINATED', 'TERMINATED'], kernel.tick)).toBe('TERMINATED');

    // 实际 tick 末派生：NEW 子实体且无 RUNNING/READY 时为 NEW；全部终止且句柄延迟回收（zombie）时仍为 TERMINATED
    const pcbD = kernel.createProcess('proc_d', 320);
    const dMain = kernel.threads.getKse(pcbD.kseIds[0]!)!;
    dMain.state = 'BLOCKED';
    dMain.blockReason = 'SLEEP';
    dMain.blockUntilTick = kernel.tick + 500;
    const dNew = kernel.createKlt(320, 'd_new_script');
    kernel.loadScript('d_new_script', [{ op: 'SLEEP', ticks: 500 }]);
    const dNewKse = kernel.threads.getKse(dNew)!;
    dNewKse.state = 'NEW';
    kernel.step(1);
    expect(pcbD.state).toBe('NEW');
    // 让两个子实体全部终止并标记延迟映射句柄僵尸
    dNewKse.state = 'BLOCKED';
    dNewKse.blockUntilTick = kernel.tick + 500;
    kernel.terminateKse(dMain.kseId);
    kernel.terminateKse(dNewKse.kseId);
    const handle = kernel.memory.getProcessPageTable(320);
    handle.isZombie = true;
    handle.deferredMappingCount = 1;
    kernel.step(1);
    expect(pcbD.state).toBe('TERMINATED');
    expect(pcbD.exitTick).not.toBeNull();
    void pcbC;
  });

  it('test_pagecache_eviction_no_stale_blockid', () => {
    const kernel = new Kernel({ cpuCount: 4, totalFrames: 512, backgroundDaemons: false });
    const pcb = kernel.createProcess('pc_app', 400);
    const kseId = pcb.kseIds[0]!;
    const kse = kernel.threads.getKse(kseId)!;
    // 预编译脚本：打开同一文件并读若干不同页缓存块（通过多次读页缓存 miss 形成多个缓存项）
    kernel.loadScript('open_only', [{ op: 'OPEN', fileKey: 'shared_cache_file', saveFdAs: 'fd' }]);
    kse.execContext.currentFunc = 'open_only';
    kernel.stepContext(kse.execContext, 400, kseId, null);
    const fd = kse.execContext.localVars.get('fd')!;
    expect(fd).toBeGreaterThan(0);
    const inodeId = kernel.devices.getFd(pcb, fd)!.targetId;

    // 通过内部公开 pageCache 与 M sysAlloc 构造干净/脏两类缓存页（模拟多次块粒度缓存驻留）
    const basePages = kernel.getMetricsSnapshot().freePoolFrames;
    const cleanIds: number[] = [];
    const dirtyIds: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const dirty = i % 2 === 1;
      const blockId = kernel.allocate({
        pid: 400, kseId, creatorUtid: null, sizeBytes: 4096, isShared: false,
        isKernelOwned: true, isKernelStack: false, channel: 'KERNEL_BUFFER',
        allocSiteId: 'test_pc@pc', anchor: { kind: 'INODE_CACHE', targetId: inodeId }, tick: kernel.tick,
      });
      expect(blockId.ok).toBe(true);
      const id = blockId.blockId;
      kernel.devices.pageCache.set(`${inodeId}:${i}`, {
        blockId: id, lastAccessTick: i, dirty, ready: true, inodeId, pageIdx: i,
      });
      if (dirty) dirtyIds.push(id);
      else cleanIds.push(id);
    }
    expect(kernel.devices.pageCache.size).toBe(6);
    const pageTableBefore = kernel.memory.kernelPageTable.size;

    // 1) inodeOpenCount 未归零时 LRU 只收干净页且先删索引，绝不收脏页
    expect(kernel.devices.inodeOpenCount).toBeGreaterThan(0);
    const freedFrames = kernel.devices.reclaimCleanPageCache(2);
    expect(freedFrames).toBeGreaterThanOrEqual(2);
    for (const id of cleanIds) {
      if (kernel.memory.getBlock(id)!.freed) {
        // 已释放的块绝不出现在 pageCache 中
        for (const entry of kernel.devices.pageCache.values()) expect(entry.blockId).not.toBe(id);
      }
    }
    for (const id of dirtyIds) {
      expect(kernel.memory.getBlock(id)!.freed).toBe(false);
    }
    // 所有剩余 pageCache 项指向的块全部存活（无悬空 blockId）
    for (const entry of kernel.devices.pageCache.values()) {
      expect(kernel.memory.getBlock(entry.blockId)?.freed).toBe(false);
    }

    // 2) close(fd) 使 inode 引用归零 -> closeAnchor 写回脏页、清索引、释放所有 INODE_CACHE 块
    kernel.loadScript('close_fd', [{ op: 'CLOSE', fdVar: 'fd' }]);
    kse.execContext.currentFunc = 'close_fd';
    kse.execContext.pc = 0;
    kse.execContext.localVars.set('fd', fd);
    kernel.stepContext(kse.execContext, 400, kseId, null);
    expect(kernel.devices.inodeOpenCount).toBe(0);
    expect(kernel.devices.pageCache.size).toBe(0);
    for (const id of [...cleanIds, ...dirtyIds]) {
      expect(kernel.memory.getBlock(id)!.freed).toBe(true);
    }
    expect(kernel.memory.kernelPageTable.size).toBeLessThan(pageTableBefore);
    expect(kernel.getMetricsSnapshot().freePoolFrames).toBeGreaterThanOrEqual(basePages);
    expect(kernel.verify()).toEqual([]);
  });

  it('test_io_read_pin_userbuf_dma_and_anchor_close', () => {
    const kernel = new Kernel({ cpuCount: 2, totalFrames: 256, backgroundDaemons: false });
    const pcb = kernel.createProcess('dma_app', 450);
    kernel.loadScript('pin_dma_read', [
      { op: 'OPEN', fileKey: 'dma_pin_file', saveFdAs: 'fd' },
      { op: 'MALLOC', size: 1024, saveAs: 'ubuf' },
      {
        op: 'IO_READ', fdVar: 'fd', size: 4096, pinUserBuf: true, nonBlock: true,
        userBufVar: 'ubuf', saveResultAs: 'got',
      },
      { op: 'FREE', varName: 'ubuf' },
      { op: 'CLOSE', fdVar: 'fd' },
      { op: 'EXIT' },
    ]);
    kernel.loadScript('pin_dma_only', [
      { op: 'OPEN', fileKey: 'dma_exit_file', saveFdAs: 'fd' },
      { op: 'MALLOC', size: 1024, saveAs: 'ubuf' },
      { op: 'IO_READ', fdVar: 'fd', size: 4096, pinUserBuf: true, nonBlock: true, userBufVar: 'ubuf', saveResultAs: 'got' },
      { op: 'EXIT' },
    ]);

    // A) pinUserBuf + nonBlock:true 仍强制阻塞至 IRQ1，DMA 期间钉住不可 free，IRQ1 解钉后恢复并正常释放
    const kltA = kernel.createKlt(450, 'pin_dma_read');
    const execA = kernel.threads.getKse(kltA)!.execContext;
    const interruptBase = kernel.getMetricsSnapshot().interruptCount;
    // 手工步进前两条（OPEN, MALLOC）再执行 IO_READ 立即观察阻塞现场
    expect(kernel.stepContext(execA, 450, kltA, null)).toBe('ADVANCE');
    expect(kernel.stepContext(execA, 450, kltA, null)).toBe('ADVANCE');
    const userBufId = execA.localVars.get('ubuf')!;
    expect(userBufId).toBeGreaterThan(0);
    expect(kernel.stepContext(execA, 450, kltA, null)).toBe('BLOCKED'); // 忽略 nonBlock:true 强制阻塞
    const kseA = kernel.threads.getKse(kltA)!;
    expect(kseA.state).toBe('BLOCKED');
    expect(kseA.blockReason).toBe('DISK_IO');
    expect(execA.pc).toBe(2);
    expect(execA.pendingOp).toMatchObject({ kind: 'BLOCKING_SYSCALL', syscallName: 'IO_READ', resumePc: 3 });
    const pinnedBlock = kernel.memory.getBlock(userBufId)!;
    expect(pinnedBlock.dmaPinCount).toBe(1);
    // DMA 进行中 sys_free 返回 false 且计 busyFreeCount，不释放不修改所有权
    const holdersBefore = new Set(pinnedBlock.handleHolders);
    const busyBefore = kernel.getMetricsSnapshot().busyFreeCount;
    expect(kernel.memory.sysFree(450, kltA, null, userBufId, kernel.tick)).toBe(false);
    expect(kernel.getMetricsSnapshot().busyFreeCount).toBe(busyBefore + 1);
    expect(kernel.memory.getBlock(userBufId)!.handleHolders).toEqual(holdersBefore);

    // 推进直到 IRQ1 完成
    for (let i = 0; i < 60 && execA.pc === 2; i += 1) {
      kernel.step(1);
    }
    expect(execA.pc).toBe(3); // 只恢复一次推进到 FREE
    expect(execA.localVars.get('got')).toBe(4096);
    expect(kernel.getMetricsSnapshot().interruptCount).toBe(interruptBase + 1);
    // 再步进 FREE -> CLOSE -> EXIT
    for (let i = 0; i < 60 && kseA.state !== 'TERMINATED'; i += 1) {
      kernel.step(1);
    }
    expect(kernel.memory.getBlock(userBufId)!.freed).toBe(true);
    expect(kernel.getMetricsSnapshot().busyFreeCount).toBe(busyBefore + 1); // 解钉后的正常 FREE 不再产生 busyFree
    expect(kernel.devices.pageCache.size).toBe(0); // CLOSE 触发 closeAnchor 清空页缓存

    // B) 若发起钉页 I/O 的执行流在 IRQ1 前终止退出，IRQ1 到点仍安全解钉，绝不产生悬空访问或 pin 泄漏
    const kltB = kernel.createKlt(450, 'pin_dma_only');
    const execB = kernel.threads.getKse(kltB)!.execContext;
    kernel.stepContext(execB, 450, kltB, null); // OPEN
    kernel.stepContext(execB, 450, kltB, null); // MALLOC
    const userBufB = execB.localVars.get('ubuf')!;
    expect(kernel.stepContext(execB, 450, kltB, null)).toBe('BLOCKED');
    expect(kernel.memory.getBlock(userBufB)!.dmaPinCount).toBe(1);
    kernel.terminateKse(kltB);
    kernel.step(60); // 跨过磁盘 I/O 完成时刻
    expect(kernel.memory.getBlock(userBufB)!.dmaPinCount).toBe(0); // IRQ1 completeDmaIo 已解钉
    expect(kernel.verify()).toEqual([]);
    expect(pcb.pid).toBe(450);
  });

  it('test_s4_s6_world_bridge_exact_emit_and_channel_discipline', () => {
    const s4 = new Kernel();
    s4.loadScenario('S4', 42);
    expect(s4.processes.get(601)).toBeUndefined(); // createAtTick=600 延迟创建
    s4.step(599);
    expect(s4.processes.get(601)).toBeUndefined();
    s4.step(1); // tick 600：先建 601 与通道 KSE 再投递首批
    expect(s4.tick).toBe(600);
    const p601 = s4.processes.get(601)!;
    expect(p601).toBeDefined();
    const channelKses = p601.kseIds.map((id) => s4.threads.getKse(id)!);
    const mainChannel = channelKses[0]!;
    expect(channelKses.length).toBeGreaterThanOrEqual(2); // main + 额外 KLT 通道
    for (const ck of channelKses) {
      if (!ck.worldDriven) continue;
      expect(ck.state).toBe('BLOCKED');
      expect(ck.blockReason).toBe('WORLD_CHANNEL');
      expect(ck.blockUntilTick).toBe(-1);
      expect(ck.cpuId).toBe(-1);
      expect(ck.kernelDebtTicks).toBe(0);
    }
    expect(mainChannel.worldDriven).toBe(true);

    s4.step(120); // 推进到 tick 720，跨多个 20 tick 间隔的 fast/slow 批次
    const firstAttempts = s4.getWorldFirstAttemptTicks();
    expect(firstAttempts.length).toBeGreaterThanOrEqual(12); // emitTick 600..720 共 7 个批次点 × 2 通道至少部分
    for (const item of firstAttempts) {
      expect(item.firstAttemptTick).toBe(item.emitTick); // 首次尝试全局 tick 严格等于 emitTick
    }
    for (const ck of channelKses) {
      expect(ck.cpuId).toBe(-1);
      expect(ck.kernelDebtTicks).toBe(0); // 通道代表 KSE 全程无债务、未上 CPU
      expect(ck.state).toBe('BLOCKED');
    }
    // 自然释放到期工作正常且无非法释放
    s4.step(900);
    expect(s4.getMetricsSnapshot().invalidFreeCount).toBe(0);
    expect(s4.verify()).toEqual([]);

    // S6 第 0 批在 t=0（load 时）精确发起且不重复投递
    const s6 = new Kernel();
    s6.loadScenario('S6', 42);
    expect(s6.tick).toBe(0);
    expect(s6.getWorldFirstAttemptTicks()).toHaveLength(1);
    expect(s6.getWorldFirstAttemptTicks()[0]).toMatchObject({ emitTick: 0, firstAttemptTick: 0 });
    s6.step(1);
    expect(s6.getWorldFirstAttemptTicks()).toHaveLength(1); // 不重复
    s6.step(20); // tick 21：第 20 tick 批次已在 20 发起
    const s6Attempts = s6.getWorldFirstAttemptTicks();
    expect(s6Attempts).toHaveLength(2);
    expect(s6Attempts[1]).toMatchObject({ emitTick: 20, firstAttemptTick: 20 });
  });

  it('T1 四夹具栈物理片数精确对齐 64/4/16/4 与 32/32/32/0', () => {
    const expected: Record<'KLT' | 'ULT' | 'LWP' | 'FIBER', [number, number]> = {
      KLT: [64, 32],
      ULT: [4, 32],
      LWP: [16, 32],
      FIBER: [4, 0],
    };
    for (const model of ['KLT', 'ULT', 'LWP', 'FIBER'] as const) {
      const kernel = new Kernel();
      kernel.loadT1Fixture(model);
      let kernelStackFrames = 0;
      let userStackFrames = 0;
      for (const b of kernel.memory.getAllBlocks()) {
        if (b.freed) continue;
        if (b.isKernelStack) kernelStackFrames += b.pfns.length;
        else if (b.channel === 'USER_STACK') userStackFrames += b.pfns.length;
      }
      expect([kernelStackFrames, userStackFrames]).toEqual(expected[model]);
    }
  });

  it('test_mixed_waitqueue_kse_ucb_fifo_exec_tag_and_context_finish', () => {
    /*
     * 补齐方案 §12.1 `test_kernel_anchor_tag_and_stack_release_guard` 的第 ④ 点跨层语义：
     * 同一 waitQueue 混杂 KSE 标签（`${pid}:${kseId}`）与 UCB 标签（`${pid}:u${utid}`）时，
     * UNLOCK 必须严格按 FIFO execTag 顺序移交并唤醒，且各自收尾到正确的 ExecContext（不串 pc/pendingOp/宿主代理标记）。
     */
    const kernel = new Kernel({ cpuCount: 1, totalFrames: 256, backgroundDaemons: false });
    kernel.createProcess('mix_wait', 10);
    kernel.loadScript('lock_mix', [{ op: 'LOCK', mutexName: 'm_mix' }]);
    kernel.loadScript('unlock_mix', [{ op: 'UNLOCK', mutexName: 'm_mix' }]);

    const ownerKseId = kernel.createKlt(10, 'lock_mix');
    const ownerExec = kernel.threads.getKse(ownerKseId)!.execContext;
    expect(kernel.stepContext(ownerExec, 1, ownerKseId, null)).toBe('ADVANCE');
    const mutexId = '10:m_mix';
    expect(kernel.sync.getMutex(mutexId)!.ownerTag).toBe(`10:${ownerKseId}`);

    // 按 KSE1 -> UCB -> KSE2 的顺序进入同一互斥锁 waitQueue
    const kseW1 = kernel.createKlt(10, 'lock_mix');
    const hostKseId = kernel.createKlt(10, 'lock_mix');
    const utidW = kernel.createUlt(10, hostKseId, 'lock_mix');
    const kseW2 = kernel.createKlt(10, 'lock_mix');

    expect(kernel.stepContext(kernel.threads.getKse(kseW1)!.execContext, 2, kseW1, null)).toBe('BLOCKED');
    const ucb = kernel.threads.getUcb(utidW)!;
    expect(kernel.stepContext(ucb.execContext, 3, hostKseId, utidW)).toBe('BLOCKED');
    expect(kernel.stepContext(kernel.threads.getKse(kseW2)!.execContext, 4, kseW2, null)).toBe('BLOCKED');

    const mutex = kernel.sync.getMutex(mutexId)!;
    const expectedTags = [`10:${kseW1}`, `10:u${utidW}`, `10:${kseW2}`];
    expect(mutex.waitQueue).toEqual(expectedTags);

    interface WaiterInfo {
      tag: string;
      isUcb: boolean;
      kseId: number;
      utid: number | null;
      ctx: import('../../src/core/types').ExecContext;
    }
    const waiters: WaiterInfo[] = [
      { tag: `10:${kseW1}`, isUcb: false, kseId: kseW1, utid: null, ctx: kernel.threads.getKse(kseW1)!.execContext },
      { tag: `10:u${utidW}`, isUcb: true, kseId: hostKseId, utid: utidW, ctx: ucb.execContext },
      { tag: `10:${kseW2}`, isUcb: false, kseId: kseW2, utid: null, ctx: kernel.threads.getKse(kseW2)!.execContext },
    ];
    const heldSetOf = (w: WaiterInfo): Set<string> => (w.isUcb ? ucb.heldMutexIds : kernel.threads.getKse(w.kseId)!.heldMutexIds);

    // 依次由当前持锁者释放锁：每次都只能唤醒队首 execTag，其余未轮到者保持 BLOCKED 且 pendingResult 仍为 null
    const pendingResultOf = (ctx: WaiterInfo['ctx']): number | null | undefined =>
      ctx.pendingOp && ctx.pendingOp.kind === 'BLOCKING_SYSCALL' ? ctx.pendingOp.pendingResult : undefined;
    let currentOwnerCtx = ownerExec;
    let currentOwnerKse = ownerKseId;
    let currentOwnerUtid: number | null = null;
    for (let i = 0; i < waiters.length; i += 1) {
      currentOwnerCtx.currentFunc = 'unlock_mix';
      currentOwnerCtx.pc = 0;
      expect(kernel.stepContext(currentOwnerCtx, 10 + i, currentOwnerKse, currentOwnerUtid)).toBe('ADVANCE');

      const target = waiters[i]!;
      expect(mutex.ownerTag).toBe(target.tag);
      expect(mutex.state).toBe('HELD');
      expect(target.ctx.pendingOp).toMatchObject({ syscallName: 'LOCK', pendingResult: 0 });
      expect(heldSetOf(target).has(mutexId)).toBe(true);

      for (let j = i + 1; j < waiters.length; j += 1) {
        const later = waiters[j]!;
        expect(pendingResultOf(later.ctx)).toBeNull();
        expect(later.isUcb ? ucb.state : kernel.threads.getKse(later.kseId)!.state).toBe('BLOCKED');
      }

      // 被唤醒者恢复执行：只推进自己的 ExecContext，交付 0 并清除 pendingOp
      const pcBefore = target.ctx.pc;
      const status = kernel.stepContext(target.ctx, 20 + i, target.kseId, target.utid);
      expect(status).toBe('ADVANCE');
      expect(target.ctx.pc).toBe(pcBefore + 1);
      expect(target.ctx.pendingOp).toBeNull();
      if (target.isUcb) {
        expect(ucb.state).toBe('READY');
        expect(kernel.threads.getKse(hostKseId)!.blockedOnBehalfOfUtid).toBeNull();
      }
      expect(kernel.verify()).toEqual([]);

      currentOwnerCtx = target.ctx;
      currentOwnerKse = target.kseId;
      currentOwnerUtid = target.utid;
    }

    // 最后一名持有者释放后队列清空、锁回到 FREE
    currentOwnerCtx.currentFunc = 'unlock_mix';
    currentOwnerCtx.pc = 0;
    expect(kernel.stepContext(currentOwnerCtx, 40, currentOwnerKse, currentOwnerUtid)).toBe('ADVANCE');
    expect(mutex.waitQueue).toEqual([]);
    expect(mutex.state).toBe('FREE');
    expect(mutex.ownerTag).toBeNull();
    expect(kernel.verify()).toEqual([]);
  });

  it('test_io_read_single_kse_exit_keeps_ready_cache_hit_and_anchor_close', () => {
    /*
     * 补齐方案 §12.1 `test_kernel_anchor_tag_and_stack_release_guard` 第 ①② 点的真实 IO_READ 跨层链路：
     * 阻塞 IO_READ 建页缓存（唯一 holder 为 KERNEL:ANCHOR）→ IRQ1 完成置 READY → 发起 KSE 单独退出而同进程其它 KSE 存活
     * → 兄弟 KSE 再次 IO_READ 命中同一 READY 块（不新分配、不阻塞）→ CLOSE 使 inodeOpenCount 归零触发 closeAnchor 清索引并释放物理块。
     */
    const kernel = new Kernel({ cpuCount: 2, totalFrames: 256, backgroundDaemons: false });
    const pid = 77;
    kernel.createProcess('cache_proc', pid);
    kernel.loadScript('rd_cached', [
      { op: 'OPEN', fileKey: 'kse_shared_cache_file', saveFdAs: 'fd' },
      { op: 'IO_READ', fdVar: 'fd', size: 4096, saveResultAs: 'n' },
    ]);
    kernel.loadScript('close_cached', [{ op: 'CLOSE', fdVar: 'fd' }]);

    const kseA = kernel.createKlt(pid, 'rd_cached');
    const execA = kernel.threads.getKse(kseA)!.execContext;

    expect(kernel.stepContext(execA, kernel.tick, kseA, null)).toBe('ADVANCE'); // OPEN
    const fdNum = execA.localVars.get('fd')!;
    expect(fdNum).toBeGreaterThan(0);
    expect(kernel.stepContext(execA, kernel.tick, kseA, null)).toBe('BLOCKED'); // IO_READ 阻塞

    const entriesBefore = [...kernel.devices.pageCache.entries()];
    expect(entriesBefore).toHaveLength(1);
    const [cacheKey, entryBefore] = entriesBefore[0]!;
    const cacheBlockId = entryBefore.blockId;
    const cacheBlock = kernel.memory.getBlock(cacheBlockId)!;
    expect(cacheBlock.handleHolders).toEqual(new Set(['KERNEL:ANCHOR']));
    expect(cacheBlock.handleHolders.has(`${pid}:${kseA}`)).toBe(false);
    expect(cacheBlock.channel).toBe('KERNEL_BUFFER');
    expect(cacheBlock.isKernelStack).toBe(false);

    for (let i = 0; i < 80 && execA.pc < 2; i += 1) kernel.step(1);
    expect(execA.pc).toBe(2); // IRQ1 已交付结果并恢复推进
    expect(execA.localVars.get('n')).toBe(4096);
    expect(kernel.devices.pageCache.get(cacheKey)!.ready).toBe(true);

    // 在 KSE A 退出前创建同进程兄弟 KSE B（不再调用 kernel.step，确保 B 不被后台调度改变现场）
    const kseB = kernel.createKlt(pid, 'rd_cached');
    const execB = kernel.threads.getKse(kseB)!.execContext;

    // 发起分配的 KSE A 单独退出，同进程 KSE B 仍存活，进程未退出
    kernel.terminateKse(kseA);
    expect(kernel.threads.getKse(kseA)!.state).toBe('TERMINATED');
    expect(kernel.threads.getKse(kseB)!.state).not.toBe('TERMINATED');
    expect(kernel.devices.pageCache.get(cacheKey)).toBeDefined();
    expect(kernel.memory.getBlock(cacheBlockId)!.freed).toBe(false);
    expect(kernel.memory.getBlock(cacheBlockId)!.handleHolders).toEqual(new Set(['KERNEL:ANCHOR']));

    // 同进程兄弟 KSE B 再次读取同一逻辑页（pageIdx = readSeq % 512；用公开 nextReadSeq 将读序号推进至 512 使页号回到 0）：
    // 应直接命中 A 建立的 READY 页缓存（ADVANCE 不阻塞、不新增缓存项、复用同一 cacheBlockId）
    for (let i = 1; i < 512; i += 1) kernel.devices.nextReadSeq(pid);
    execB.currentFunc = 'rd_cached';
    execB.pc = 1;
    execB.localVars.set('fd', fdNum);
    const interruptBefore = kernel.getMetricsSnapshot().interruptCount;
    expect(kernel.stepContext(execB, kernel.tick, kseB, null)).toBe('ADVANCE');
    expect(execB.localVars.get('n')).toBe(4096);
    expect(execB.pc).toBe(2);
    expect(execB.pendingOp).toBeNull();
    expect(kernel.getMetricsSnapshot().interruptCount).toBe(interruptBefore); // 未触发新磁盘 I/O
    expect(kernel.devices.pageCache.get(cacheKey)!.blockId).toBe(cacheBlockId);
    expect(kernel.memory.getBlock(cacheBlockId)!.freed).toBe(false);

    // 关闭 fd 使 inodeOpenCount 归零 -> closeAnchor 先清 pageCache 索引再释放物理块，锚点桶清零
    execB.currentFunc = 'close_cached';
    execB.pc = 0;
    expect(kernel.stepContext(execB, kernel.tick, kseB, null)).toBe('ADVANCE');
    expect(kernel.devices.inodeOpenCount).toBe(0);
    expect(kernel.devices.pageCache.size).toBe(0);
    expect(kernel.memory.getBlock(cacheBlockId)!.freed).toBe(true);
    expect(kernel.memory.getHolderBlockCount('KERNEL:ANCHOR')).toBe(0);
    expect(kernel.verify()).toEqual([]);
  });

  it('test_world_channel_kse_not_scheduled_and_no_debt_pileup', () => {
    // 方案 §12.1 精确同名用例：S4/S6 世界代表 KSE 全程 BLOCKED/WORLD_CHANNEL、不占核；世界桥救急 compact 不给代表 KSE 记余额但全局总账按 2*movedSlots 增加。
    for (const sc of ['S4', 'S6'] as const) {
      const k = new Kernel({ cpuCount: 4, policyGroup: 'G4_OURS', backgroundDaemons: false });
      k.loadScenario(sc, 2026001);
      k.step(sc === 'S4' ? 600 : 0);
      const worldKses = k.threads.allKses().filter((x) => x.worldDriven);
      expect(worldKses.length).toBeGreaterThan(0);
      for (let t = 0; t < 120; t += 1) {
        k.step(1);
        for (const wk of k.threads.allKses().filter((x) => x.worldDriven)) {
          expect(wk.state).toBe('BLOCKED');
          expect(wk.blockReason).toBe('WORLD_CHANNEL');
          expect(wk.cpuId).toBe(-1); // 从未进入 CPU 运行态、不占核面板运行指示
        }
      }
      expect(k.policy.getEstimateForContext('world_probe_untracked_site', false, false, k.tick).behaviorTag).toBe('BT_UNKNOWN');
      expect(k.verify()).toEqual([]);
    }

    // 人为构造同尺寸半满页碎片并压空 FreePool，通过世界桥同款 sysAlloc(..., { skipKseDebtCharge: true }) 触发救急合并腾空
    const k = new Kernel({ cpuCount: 1, totalFrames: 256, policyGroup: 'G4_OURS', backgroundDaemons: false });
    k.loadScenario('S6', 7);
    const channelKse = k.threads.allKses().find((x) => x.worldDriven)!;
    expect(channelKse).toBeDefined();
    const allocOpts = { skipKseDebtCharge: true } as const;
    const makeReq = (sizeBytes: number, site: string) => ({
      pid: channelKse.pid,
      kseId: channelKse.kseId,
      creatorUtid: null,
      sizeBytes,
      isShared: false,
      isKernelOwned: false,
      isKernelStack: false,
      channel: 'BUSINESS' as const,
      allocSiteId: site,
      anchor: null,
      tick: k.tick,
    });

    const seedIds: number[] = [];
    for (let i = 0; i < 64; i += 1) {
      const out = k.memory.sysAlloc(makeReq(512, 'world_compact_seed'), allocOpts);
      expect(out.ok).toBe(true);
      seedIds.push(out.blockId);
    }
    // 隔一个释放一半槽位，制造多张可合并的半满页
    for (let i = 0; i < seedIds.length; i += 2) {
      k.memory.sysFree(channelKse.pid, channelKse.kseId, null, seedIds[i]!, k.tick);
    }
    // 独占大片块耗尽公共 FreePool 使后续申请必然进入缺片救急链
    let guard = 0;
    while (k.memory.getFreePoolFrames() >= 8 && guard < 512) {
      guard += 1;
      k.memory.sysAlloc(makeReq(32768, 'world_pool_drain'), allocOpts);
    }
    guard = 0;
    while (k.memory.getFreePoolFrames() > 0 && guard < 64) {
      guard += 1;
      k.memory.sysAlloc(makeReq(4096, 'world_pool_drain_4k'), allocOpts);
    }
    expect(k.memory.getFreePoolFrames()).toBe(0);

    const m0 = k.memory.getMetricsSnapshot();
    const debtTotal0 = k.kernelDebtTicksTotal;
    const kseDebt0 = channelKse.kernelDebtTicks;
    for (let attempt = 0; attempt < 8 && k.memory.getMetricsSnapshot().movedSlots === m0.movedSlots; attempt += 1) {
      k.memory.sysAlloc(makeReq(512, 'world_compact_seed'), allocOpts);
    }
    const m1 = k.memory.getMetricsSnapshot();
    const movedDelta = m1.movedSlots - m0.movedSlots;
    expect(movedDelta).toBeGreaterThan(0);
    expect(m1.compactCpuTicksSpent - m0.compactCpuTicksSpent).toBe(2 * movedDelta);
    expect(channelKse.kernelDebtTicks - kseDebt0).toBe(0); // 代表 KSE 的 kernelDebtTicks 增量严格为 0
    expect(k.kernelDebtTicksTotal - debtTotal0).toBe(2 * movedDelta); // 全局总账如实承担 2*movedSlots 成本
    expect(k.verify()).toEqual([]);
  }, 120000);

  it('test_scenarios_all_groups_matrix', () => {
    // 方案 §12.1 精确同名用例：S1~S6 与 H-S1/H-S2 在 G1/G2/G3/G6/G4 下全部跑完且无异常、无不变量违例。
    const scenarios: ScenarioId[] = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'H-S1', 'H-S2'];
    const groups = ['G1_FF', 'G2_BF', 'G3_FQ', 'G6_SITE_ONLY', 'G4_OURS'];
    for (const scenarioId of scenarios) {
      for (const groupId of groups) {
        const r = runBatch({ groupId, scenarioId, seed: 2026001, ticks: 800 });
        expect(r.invariantErrors, `${scenarioId}×${groupId} 不变量违例`).toEqual([]);
        expect(r.metrics.durationTicks).toBe(800);
        expect(r.fingerprint).toMatch(/^[0-9a-f]{16}$/);
      }
    }
  }, 180000);
});
