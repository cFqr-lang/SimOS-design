import { describe, expect, it } from 'vitest';
import { Kernel } from '../../../01_组长_架构与内核/src/core/kernel';
import { Scheduler } from '../../src/core/scheduler';
import { SyncIpc } from '../../src/core/sync_ipc';
import { getWorkloadTemplate } from '../../../04_成员_设备世界与可视化/src/world/templates';
import type { KSE, MicroInstr, UCB, WorkloadKind } from '../../../01_组长_架构与内核/src/core/types';

function makeWorkerScript(): MicroInstr[] {
  return [{ op: 'LOOP', times: 4000, body: [{ op: 'TOUCH', varName: 'z' }] }];
}

function makeDiskScript(key: string): MicroInstr[] {
  return [
    { op: 'OPEN', fileKey: key, saveFdAs: 'fd_io' },
    { op: 'IO_READ', fdVar: 'fd_io', size: 512 },
  ];
}

describe('A 组内核 / 线程 / 调度 / 同步契约测试（v2.5.5）', () => {
  it('scheduler_rr_fair_round_robin_and_priority_preemption', () => {
    // 1) RR：三个同优先级 KSE 按 20 tick 时间片轮转，长时间运行无人独占、无人饿死
    const rr = new Kernel({ cpuCount: 1, quantumTicks: 20, backgroundDaemons: false, schedulerAlgorithm: 'RR' });
    const pcb = rr.createProcess('rr_host', 11, 5, { pureCarrier: true });
    const k1 = rr.createKlt(11, 'rr_spin');
    const k2 = rr.createKlt(11, 'rr_spin');
    const k3 = rr.createKlt(11, 'rr_spin');
    rr.loadScript('rr_spin', makeWorkerScript());
    // 用线程自身脚本覆盖主线程：直接使用 createKlt 的三个 KSE
    const startPc = [k1, k2, k3].map((id) => rr.threads.getKse(id)!.execContext.pc);
    rr.step(120);
    const pcs = [k1, k2, k3].map((id) => rr.threads.getKse(id)!.execContext.pc);
    // 单核 120 tick：三者均稳定推进（含切换债务开销后约各 20 条左右），无人独占、无人饿死
    const deltas = pcs.map((pc, i) => pc - startPc[i]!);
    expect(Math.min(...deltas)).toBeGreaterThanOrEqual(12);
    expect(Math.max(...deltas) - Math.min(...deltas)).toBeLessThanOrEqual(15);
    expect(pcb.pid).toBe(11);

    // 2) PRIORITY：高优先级（数值小）KSE 抢占低优先级运行者；同优先级内部 RR 公平
    const pr = new Kernel({ cpuCount: 1, quantumTicks: 20, backgroundDaemons: false, schedulerAlgorithm: 'PRIORITY' });
    pr.loadScript('hi_loop', [{ op: 'LOOP', times: 200, body: [{ op: 'TOUCH', varName: 'h' }] }]);
    pr.loadScript('lo_loop', [{ op: 'LOOP', times: 200, body: [{ op: 'TOUCH', varName: 'l' }] }]);
    const prPcb = pr.createProcess('lo_pcb', 21, 8);
    pr.terminateKse(prPcb.kseIds[0]!);
    const loA = pr.createKlt(21, 'lo_loop');
    const loB = pr.createKlt(21, 'lo_loop');
    const loAK = pr.threads.getKse(loA)!;
    const loBK = pr.threads.getKse(loB)!;
    loAK.priority = 8;
    loBK.priority = 8;
    // 先让两个低优先级运行若干 tick 建立初始进度
    pr.step(45);
    expect(loAK.execContext.pc).toBeGreaterThan(0);
    // 高优先级 KSE 出现后抢占低优先级运行者
    const hiKseId = pr.createKlt(21, 'hi_loop');
    const hiK = pr.threads.getKse(hiKseId)!;
    hiK.priority = 1;
    hiK.kernelDebtTicks = 0;
    const loPcBeforeHiRuns = loAK.execContext.pc + loBK.execContext.pc;
    pr.step(15);
    // 高优先级 KSE 持续运行，低优先级之和几乎不推进（已被抢占）
    expect(hiK.execContext.pc).toBeGreaterThan(5);
    const loPcAfterHiRuns = loAK.execContext.pc + loBK.execContext.pc;
    expect(loPcAfterHiRuns - loPcBeforeHiRuns).toBeLessThan(10);
  });

  it('test_klt_non_cascade_block', () => {
    const kernel = new Kernel({ cpuCount: 4, totalFrames: 256, backgroundDaemons: false });
    const pcb = kernel.createProcess('klt_app', 10);
    const scriptKlt: MicroInstr[] = [
      ...makeDiskScript('klt_block_file'),
      { op: 'LOOP', times: 500, body: [{ op: 'TOUCH', varName: 'x' }] },
    ];
    kernel.loadScript('klt_io_once', scriptKlt);
    const blockerKseId = kernel.createKlt(10, 'klt_io_once');
    const workers = [kernel.createKlt(10, 'klt_io_once'), kernel.createKlt(10, 'klt_io_once'), kernel.createKlt(10, 'klt_io_once')];
    // 让 3 个同伴跑纯计算脚本，只有 blocker 跑磁盘阻塞脚本
    kernel.loadScript('klt_pure', makeWorkerScript());
    for (const id of workers) {
      const k = kernel.threads.getKse(id)!;
      k.execContext.currentFunc = 'klt_pure';
      k.execContext.pc = 0;
    }

    let sawBlocked = false;
    for (let i = 0; i < 80; i += 1) {
      kernel.step(1);
      const blocker = kernel.threads.getKse(blockerKseId)!;
      if (blocker.state === 'BLOCKED' && blocker.blockReason === 'DISK_IO') {
        sawBlocked = true;
        break;
      }
    }
    expect(sawBlocked).toBe(true);
    const blocker = kernel.threads.getKse(blockerKseId)!;
    const blockerPcAtBlock = blocker.execContext.pc;
    const workerPcStart = workers.map((id) => kernel.threads.getKse(id)!.execContext.pc);

    for (let i = 0; i < 120; i += 1) {
      if (blocker.state !== 'BLOCKED') break;
      const allAdvanced = workers.every((id, idx) => kernel.threads.getKse(id)!.execContext.pc > workerPcStart[idx]!);
      if (allAdvanced) break;
      kernel.step(1);
    }
    // 只有发起 IO_READ 的 KLT 阻塞，其它 3 个同进程 KLT 不连带，pc 持续前进
    expect(blocker.state).toBe('BLOCKED');
    expect(blocker.blockReason).toBe('DISK_IO');
    expect(blocker.execContext.pc).toBe(blockerPcAtBlock);
    for (let i = 0; i < workers.length; i += 1) {
      const w = kernel.threads.getKse(workers[i]!)!;
      expect(w.state).not.toBe('BLOCKED');
      expect(w.execContext.pc).toBeGreaterThan(workerPcStart[i]!);
    }

    // IRQ1 后该 KLT 被唤醒推进后续指令
    for (let i = 0; i < 40; i += 1) {
      kernel.step(1);
      if (blocker.execContext.pc > blockerPcAtBlock) break;
    }
    expect(blocker.execContext.pc).toBeGreaterThan(blockerPcAtBlock);
    expect(pcb.state).not.toBe('TERMINATED');
  });

  it('test_klt_has_both_user_and_kernel_stacks', () => {
    const kernel = new Kernel({ cpuCount: 2, totalFrames: 256, backgroundDaemons: false });
    const pcb = kernel.createProcess('stack_app', 12);
    const kltId = kernel.createKlt(12, 'main');
    const klt = kernel.threads.getKse(kltId)!;
    expect(klt.kernelStackBlockId).toBeGreaterThan(0);
    expect(klt.userStackBlockId).toBeGreaterThan(0);
    const kStack = kernel.memory.getBlock(klt.kernelStackBlockId)!;
    const uStack = kernel.memory.getBlock(klt.userStackBlockId)!;
    expect(kStack.isKernelStack).toBe(true);
    expect(kStack.channel).toBe('KERNEL_STACK');
    expect(kStack.pfns.length).toBe(4);
    expect(uStack.isKernelStack).toBe(false);
    expect(uStack.channel).toBe('USER_STACK');
    expect(uStack.pfns.length).toBe(2);

    // KTHREAD 0 片用户栈，有内核栈
    const ktId = kernel.spawnKthread('main');
    const kt = kernel.threads.getKse(ktId)!;
    expect(kt.model).toBe('KTHREAD');
    expect(kt.userStackBlockId).toBe(0);
    expect(kt.kernelStackBlockId).toBeGreaterThan(0);
    expect(kernel.processes.get(kt.pid)!.isKernelProcess).toBe(true);

    // 退出后内核栈与用户栈块全部释放（含初始 15 债务在跑完后也不遗留栈）
    const baselineKernelStackPages = kernel.getMetricsSnapshot().kernelStackPagesUsed;
    const anotherId = kernel.createKlt(12, 'main');
    expect(kernel.getMetricsSnapshot().kernelStackPagesUsed).toBe(baselineKernelStackPages + 4);
    kernel.terminateKse(anotherId);
    expect(kernel.getMetricsSnapshot().kernelStackPagesUsed).toBe(baselineKernelStackPages);

    kernel.terminateKse(kltId);
    expect(kernel.memory.getBlock(kStack.blockId)!.freed).toBe(true);
    expect(kernel.memory.getBlock(uStack.blockId)!.freed).toBe(true);
    kernel.terminateKse(ktId);
    expect(kernel.memory.getBlock(kt.kernelStackBlockId)?.freed ?? true).toBe(true);
    expect(pcb.state).not.toBe('TERMINATED');
  });

  it('test_ult_cascade_block_m1', () => {
    const kernel = new Kernel({ cpuCount: 1, totalFrames: 256, backgroundDaemons: false });
    const pcb = kernel.createProcess('ult_host', 20, 5, { pureCarrier: true });
    const host = kernel.threads.getKse(pcb.kseIds[0]!)!;
    expect(host.userStackBlockId).toBe(0);
    host.ultDispatcherPid = 20;

    kernel.loadScript('ult_block_once', makeDiskScript('ult_shared_disk'));
    kernel.loadScript('ult_worker_loop', makeWorkerScript());
    const utid0 = kernel.createUlt(20, host.kseId, 'ult_block_once');
    const siblingUtids: number[] = [];
    for (let i = 1; i < 8; i += 1) {
      siblingUtids.push(kernel.createUlt(20, host.kseId, 'ult_worker_loop'));
    }
    const ucb0 = kernel.threads.getUcb(utid0)!;
    const siblings = siblingUtids.map((id) => kernel.threads.getUcb(id)!);

    // 运行到某个 UCB 内核 IO 阻塞并连带宿主
    for (let i = 0; i < 120; i += 1) {
      kernel.step(1);
      if (host.state === 'BLOCKED' && host.blockReason === 'DISK_IO') break;
    }
    expect(host.state).toBe('BLOCKED');
    expect(host.blockReason).toBe('DISK_IO');
    const blockedUtid = host.blockedOnBehalfOfUtid!;
    expect(blockedUtid).toBeGreaterThan(0);
    expect(blockerUcb(kernel, blockedUtid).state).toBe('BLOCKED');

    const siblingPcAtBlock = siblings.map((u) => u.execContext.pc);
    const cascadeStart = kernel.getMetricsSnapshot().carrierBlockCascadeTicks;
    const interruptStart = kernel.getMetricsSnapshot().interruptCount;

    // 宿主被连带阻塞期间：其它 7 个就绪 UCB 在本调度器下停滞（宿主不被调度）
    kernel.step(10);
    expect(host.state).toBe('BLOCKED');
    for (let i = 0; i < siblings.length; i += 1) {
      if (siblings[i]!.utid !== blockedUtid) {
        expect(siblings[i]!.execContext.pc).toBe(siblingPcAtBlock[i]!);
      }
    }
    expect(kernel.getMetricsSnapshot().carrierBlockCascadeTicks).toBeGreaterThan(cascadeStart);

    // 推进到 IRQ1 唤醒并恢复：宿主重新 READY，blockedOnBehalfOfUtid 在收尾后清零，兄弟 UCB 恢复推进
    for (let i = 0; i < 80; i += 1) {
      kernel.step(1);
      if (kernel.getMetricsSnapshot().interruptCount > interruptStart) break;
    }
    expect(kernel.getMetricsSnapshot().interruptCount).toBeGreaterThan(interruptStart);

    kernel.step(40);
    expect(host.blockedOnBehalfOfUtid).toBeNull();
    expect(host.state).not.toBe('TERMINATED');
    for (let i = 0; i < siblings.length; i += 1) {
      expect(siblings[i]!.execContext.pc).toBeGreaterThan(siblingPcAtBlock[i]!);
      expect(siblings[i]!.state).not.toBe('TERMINATED');
    }
  });

  it('test_lwp_mn_static_partial_block', () => {
    const runCase = (n: number) => {
      const kernel = new Kernel({ cpuCount: n, totalFrames: 512, backgroundDaemons: false });
      const pcb = kernel.createProcess(`lwp_app_${n}`, 80, 5, { pureCarrier: true });
      kernel.loadScript('lwp_blocker', makeDiskScript(`lwp_disk_${n}`));
      kernel.loadScript('lwp_worker', makeWorkerScript());
      const carriers: number[] = [];
      for (let i = 0; i < n; i += 1) {
        const kseId = kernel.spawnLwp(80, 'lwp_worker');
        expect(kseId).toBeGreaterThan(0);
        carriers.push(kseId);
      }
      const carrierIdsSet = new Set(carriers);
      expect(carrierIdsSet.size).toBe(n);
      for (const kseId of carriers) {
        const kse = kernel.threads.getKse(kseId)!;
        expect(kse.model).toBe('LWP');
        expect(kse.userStackBlockId).toBe(0);
        // 每个 LWP 载体内核栈 4 片
        expect(kernel.memory.getBlock(kse.kernelStackBlockId)!.pfns.length).toBe(4);
      }
      const totalKernelFrames = carriers.reduce(
        (acc, id) => acc + kernel.memory.getBlock(kernel.threads.getKse(id)!.kernelStackBlockId)!.pfns.length, 0,
      );
      expect(totalKernelFrames).toBe(4 * n);

      // 16 个 UCB 按 i % n 静态绑定到 LWP 载体
      const utids: number[] = [];
      for (let i = 0; i < 16; i += 1) {
        const utid = kernel.createUlt(80, carriers[i % n]!, i === 0 ? 'lwp_blocker' : 'lwp_worker');
        utids.push(utid);
      }
      const allUcbs = utids.map((id) => kernel.threads.getUcb(id)!);
      const boundInitial = new Map(allUcbs.map((u) => [u.utid, u.boundKseId]));

      // 让绑定第一个载体的阻塞者发起磁盘 IO 并阻塞其 LWP
      for (let i = 0; i < 120; i += 1) {
        kernel.step(1);
        const c0 = kernel.threads.getKse(carriers[0]!)!;
        if (c0.state === 'BLOCKED' && c0.blockReason === 'DISK_IO') break;
      }
      const c0 = kernel.threads.getKse(carriers[0]!)!;
      expect(c0.state).toBe('BLOCKED');
      expect(c0.blockReason).toBe('DISK_IO');
      expect(c0.blockedOnBehalfOfUtid).not.toBeNull();

      const pcBefore = new Map(allUcbs.map((u) => [u.utid, u.execContext.pc]));
      const cascadeBefore = kernel.getMetricsSnapshot().carrierBlockCascadeTicks;
      kernel.step(12);
      const cascadeDelta = kernel.getMetricsSnapshot().carrierBlockCascadeTicks - cascadeBefore;

      // 绑定在第一个 LWP 上的其它 UCB 被连带停滞；其它 LWP 上的 UCB 照常推进
      const otherCarrierUcbs = allUcbs.filter((u) => u.boundKseId !== carriers[0]);
      const sameCarrierSiblings = allUcbs.filter(
        (u) => u.boundKseId === carriers[0] && u.utid !== c0.blockedOnBehalfOfUtid,
      );
      expect(otherCarrierUcbs.length).toBeGreaterThan(0);
      expect(otherCarrierUcbs.some((u) => u.execContext.pc > pcBefore.get(u.utid)!)).toBe(true);
      for (const u of sameCarrierSiblings) {
        expect(u.execContext.pc).toBe(pcBefore.get(u.utid)!);
        expect(u.carrierBlockedCascade).toBe(true);
      }
      for (const u of allUcbs) {
        expect(u.boundKseId).toBe(boundInitial.get(u.utid)!); // boundKseId 从不迁移
      }
      void pcb;
      return cascadeDelta;
    };

    const n2Cascade = runCase(2);
    const n4Cascade = runCase(4);
    expect(n2Cascade).toBeGreaterThan(0);
    expect(n4Cascade).toBeGreaterThan(0);
    expect(n2Cascade).toBeGreaterThan(n4Cascade);
  });

  it('test_fiber_cooperative_no_pool', () => {
    const kernel = new Kernel({ cpuCount: 1, totalFrames: 128, backgroundDaemons: false, schedulerAlgorithm: 'RR' });
    const pcb = kernel.createProcess('fiber_host', 30, 5, { pureCarrier: true });
    const host = kernel.threads.getKse(pcb.kseIds[0]!)!;
    host.ultDispatcherPid = 30;
    kernel.loadScript('fiber_coop', [
      { op: 'LOOP', times: 200, body: [{ op: 'TOUCH', varName: 'f' }, { op: 'YIELD' }] },
    ]);
    const utids: number[] = [];
    for (let i = 0; i < 16; i += 1) {
      utids.push(kernel.createFiber(30, host.kseId, 'fiber_coop'));
    }
    for (const utid of utids) {
      const ucb = kernel.threads.getUcb(utid)!;
      expect(ucb.model).toBe('FIBER');
      expect(ucb.userStackBlockId).toBe(0); // Fiber 0 用户栈块
    }
    // 没有 Fiber 用户栈池物理块分配
    const userStackBlocks = kernel.memory.getAllBlocks().filter((b) => !b.freed && b.channel === 'USER_STACK');
    expect(userStackBlocks).toHaveLength(0);
    const kernelStackPagesBefore = kernel.getMetricsSnapshot().kernelStackPagesUsed;

    kernel.step(1); // 首次切入宿主（初始调度）
    const switchCountAfterFirst = kernel.getMetricsSnapshot().contextSwitchCount;
    const debtTotalAfterFirst = kernel.getMetricsSnapshot().kernelDebtTicksTotal;
    const ultBefore = kernel.getMetricsSnapshot().ultSwitchCount;

    kernel.step(12);
    // 纯 YIELD 协作切换不增加内核上下文切换计数、不增加内核债务与内核栈池占用
    expect(kernel.getMetricsSnapshot().contextSwitchCount).toBe(switchCountAfterFirst);
    expect(kernel.getMetricsSnapshot().kernelDebtTicksTotal).toBe(debtTotalAfterFirst);
    expect(kernel.getMetricsSnapshot().ultSwitchCount).toBeGreaterThan(ultBefore);
    expect(kernel.getMetricsSnapshot().kernelStackPagesUsed).toBe(kernelStackPagesBefore);
  });

  it('test_kernel_stack_alloc_reclaim', () => {
    const kernel = new Kernel({ cpuCount: 2, totalFrames: 256, backgroundDaemons: true });
    const baselinePages = kernel.getMetricsSnapshot().kernelStackPagesUsed;
    const baselineKernelPtes = kernel.memory.kernelPageTable.size;
    const pcb = kernel.createProcess('reuse_app', 40, 5);
    // 首次建完进程主 KSE 栈后记录（或先建后测以主 KSE 存活）：主 KSE 存活避免整进程释放
    void pcb;

    const rounds = 1000;
    for (let i = 0; i < rounds; i += 1) {
      const kseId = kernel.createKlt(40, 'main');
      expect(kseId).toBeGreaterThan(0);
      const kse = kernel.threads.getKse(kseId)!;
      const stackBlockId = kse.kernelStackBlockId;
      expect(kernel.memory.getBlock(stackBlockId)!.isKernelStack).toBe(true);
      kernel.terminateKse(kseId);
      expect(kernel.memory.getBlock(stackBlockId)!.freed).toBe(true);
    }

    // 主 KSE 自身占 4 片内核栈，1000 轮 KLT 创建/退出后栈页与内核页表零残留
    const mainKse = kernel.threads.getKse(pcb.kseIds[0]!)!;
    const expectedBaseline = baselinePages + 4;
    expect(kernel.getMetricsSnapshot().kernelStackPagesUsed).toBe(expectedBaseline);
    expect(kernel.memory.kernelPageTable.size).toBe(baselineKernelPtes + 4);
    expect(mainKse.kernelStackBlockId).toBeGreaterThan(0);
    expect(kernel.verify()).toEqual([]);
  });

  it('test_kernel_debt_ticks_really_charge', () => {
    const kernel = new Kernel({ cpuCount: 1, quantumTicks: 20, totalFrames: 128, backgroundDaemons: false });
    const pcb = kernel.createProcess('debt_pcb', 50, 5, { pureCarrier: true });
    kernel.loadScript('debt_spin', [{ op: 'LOOP', times: 5000, body: [{ op: 'TOUCH', varName: 'd' }] }]);
    const kseId = kernel.createKlt(50, 'debt_spin');
    // 确保“单核无其它就绪竞争”：终止伴随的主 KSE，避免其周期唤醒参与 RR 切换
    kernel.terminateKse(pcb.kseIds[0]!);
    const kse = kernel.threads.getKse(kseId)!;

    // 先让初始创建债务在 CPU 上跑完归 0，再对齐到片首记录基线
    for (let i = 0; i < 80 && kse.kernelDebtTicks > 0; i += 1) {
      kernel.step(1);
    }
    expect(kse.kernelDebtTicks).toBe(0);
    kse.remainingQuantumTicks = 20; // 对齐到一个完整的 20 tick 时间片片首
    const baseTotal = kernel.getMetricsSnapshot().kernelDebtTicksTotal;
    const contextBefore = kernel.getMetricsSnapshot().contextSwitchCount;
    const pcStart = kse.execContext.pc;

    // ① 单核片首加 15 债务：前 15 tick pc 不动且 remainingQuantumTicks 同步递减
    kse.kernelDebtTicks += 15;
    kernel.chargeGlobalDebt(15);
    expect(kse.kernelDebtTicks).toBe(15);
    expect(kernel.getMetricsSnapshot().kernelDebtTicksTotal).toBe(baseTotal + 15);

    kernel.step(15);
    expect(kse.kernelDebtTicks).toBe(0);
    expect(kse.remainingQuantumTicks).toBe(5); // 同步递减 15，不重排队、不补新时间片
    expect(kse.execContext.pc).toBe(pcStart); // 前 15 tick 用户 pc 不动
    expect(kernel.getMetricsSnapshot().contextSwitchCount).toBe(contextBefore); // 未额外切出

    // 第 16 tick 在同一个时间片内恢复执行用户指令，不新增切换债务
    kernel.step(1);
    expect(kse.execContext.pc).toBeGreaterThan(pcStart);
    expect(kse.remainingQuantumTicks).toBe(4);
    expect(kernel.getMetricsSnapshot().kernelDebtTicksTotal).toBe(baseTotal + 15);

    // ② 再注入 20 tick 债务跨片：本次片耗尽重排后下一片先还债再执行，且单任务重排不产生额外切换债
    const pcBeforeSecond = kse.execContext.pc;
    kse.kernelDebtTicks += 20;
    kernel.chargeGlobalDebt(20);

    // 当前片仅剩 4 tick，4 tick 后时间片耗尽重排
    kernel.step(4);
    expect(kse.kernelDebtTicks).toBeGreaterThan(0); // 还有剩余债务结转到下一调度段
    expect(kse.state).toBe('READY'); // 时间片耗尽已重排
    expect(kse.execContext.pc).toBe(pcBeforeSecond);

    // 继续推进直到债务还完并重新执行用户指令
    let ranAfterDebt = false;
    for (let i = 0; i < 30; i += 1) {
      kernel.step(1);
      if (kse.kernelDebtTicks === 0 && kse.execContext.pc > pcBeforeSecond) {
        ranAfterDebt = true;
        break;
      }
      expect(kse.execContext.pc).toBe(pcBeforeSecond); // 债务未归 0 前 pc 绝不推进
    }
    expect(ranAfterDebt).toBe(true);
    expect(kse.kernelDebtTicks).toBe(0);
    // kernelDebtTicksTotal 增量精确等于注入的 15 + 20 = 35（还债只扣 kse 不加 total，单任务重排未加切换债）
    expect(kernel.getMetricsSnapshot().kernelDebtTicksTotal - baseTotal).toBe(35);
  });

  it('test_blocking_syscall_resume_once', () => {
    // ① IO_READ：ULT 唤醒后宿主尚未被调度前 pendingResult 已写而 pc/saveAs 未变、blockedOnBehalfOfUtid 保留，收尾后清零且 pc 只推进一次；
    // ② LOCK/SEM_WAIT 恢复收尾不重抢锁、不重复减信号量；③ POP_Q 唤醒 pendingResult 保持 null、收尾现场弹出一次写入 saveAs 并迁移 holderBlocks；
    // ④ 防抢空竞争：POP_Q 唤醒后、上 CPU 前被其他消费者抢空时，恢复重新挂回 QUEUE_WAIT 并完整保留原 pendingOp/pc/localVars/宿主标记。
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

    // ② LOCK 移交恢复不重抢锁验证（独立内核夹具 pid=61）
    const lockKernel = new Kernel({ cpuCount: 1, totalFrames: 256, backgroundDaemons: false });
    lockKernel.loadScript('lk_once', [{ op: 'LOCK', mutexName: 'm_lock_once' }]);
    lockKernel.loadScript('lk_un', [{ op: 'UNLOCK', mutexName: 'm_lock_once' }]);
    const lockOwnerPcb = lockKernel.createProcess('lk_owner', 61, 5, { pureCarrier: true });
    const lockOwnerId = lockOwnerPcb.kseIds[0]!;
    const lockHostId = lockKernel.createKlt(61, 'lk_once');
    const lockHost = lockKernel.threads.getKse(lockHostId)!;
    const lockOwner = lockKernel.threads.getKse(lockOwnerId)!;
    lockOwner.execContext.currentFunc = 'lk_once';
    lockOwner.execContext.pc = 0;
    expect(lockKernel.stepContext(lockOwner.execContext, 61, lockOwnerId, null)).toBe('ADVANCE');

    const lockUtid = lockKernel.createUlt(61, lockHostId, 'lk_once');
    const lockUcb = lockKernel.threads.getUcb(lockUtid)!;
    expect(lockKernel.stepContext(lockUcb.execContext, 61, lockHostId, lockUtid)).toBe('BLOCKED');
    expect(lockHost.blockedOnBehalfOfUtid).toBe(lockUtid);

    // 持有者 UNLOCK：直接移交队首并写 pendingResult=0，但 pc 与收尾留待 UCB 恢复执行
    lockOwner.execContext.currentFunc = 'lk_un';
    lockOwner.execContext.pc = 0;
    expect(lockKernel.stepContext(lockOwner.execContext, 61, lockOwnerId, null)).toBe('ADVANCE');
    expect(lockKernel.sync.getMutex('61:m_lock_once')?.state).toBe('HELD');
    expect(lockKernel.sync.getMutex('61:m_lock_once')?.ownerTag).toBe(`61:u${lockUtid}`);
    expect(lockUcb.heldMutexIds.has('61:m_lock_once')).toBe(true);
    expect(lockUcb.execContext.pendingOp).toMatchObject({ syscallName: 'LOCK', pendingResult: 0 });
    expect(lockUcb.execContext.pc).toBe(0);
    expect(lockHost.blockedOnBehalfOfUtid).toBe(lockUtid); // 收尾前保留宿主标记

    expect(lockKernel.stepContext(lockUcb.execContext, 61, lockHostId, lockUtid)).toBe('ADVANCE');
    expect(lockUcb.execContext.pc).toBe(1);
    expect(lockUcb.execContext.pendingOp).toBeNull();
    expect(lockHost.blockedOnBehalfOfUtid).toBeNull(); // 收尾末尾清零
    // 恢复只收尾不重新 LOCK：heldMutexIds 中该锁仍恰好 1 个，ownerTag 不变
    expect([...lockUcb.heldMutexIds].filter((m) => m === '61:m_lock_once')).toHaveLength(1);
    expect(lockKernel.sync.getMutex('61:m_lock_once')?.ownerTag).toBe(`61:u${lockUtid}`);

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

    // ③④ 空队列 POP_Q、唤醒不移交所有权、④ 防抢空重挂 QUEUE_WAIT 与现场弹出一次（独立内核夹具 pid=5）
    const popKernel = new Kernel({ cpuCount: 2, totalFrames: 256, backgroundDaemons: false });
    const hostPcb = popKernel.createProcess('host', 5, 5, { pureCarrier: true });
    const carrierId = hostPcb.kseIds[0]!;
    const carrier = popKernel.threads.getKse(carrierId)!;
    const producerId = popKernel.createKlt(5, 'producer_push');
    const producer = popKernel.threads.getKse(producerId)!;

    popKernel.loadScript('ult_pop_once', [{ op: 'POP_Q', queueName: 'q', saveAs: 'out' }]);
    popKernel.loadScript('producer_push', [
      { op: 'MALLOC', size: 512, saveAs: 'buf' },
      { op: 'PUSH_Q', queueName: 'q', varName: 'buf' },
    ]);
    const waiterUtid = popKernel.createUlt(5, carrierId, 'ult_pop_once');
    const waiter = popKernel.threads.getUcb(waiterUtid)!;
    const holderBaseCount = popKernel.memory.getHolderBlockCount(`5:u${waiterUtid}`);

    waiter.execContext.localVars.set('out', 99);
    expect(popKernel.stepContext(waiter.execContext, 5, carrierId, waiterUtid)).toBe('BLOCKED');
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
    popKernel.stepContext(producer.execContext, 5, producerId, null);
    const blockId = producer.execContext.localVars.get('buf')!;
    expect(blockId).toBeGreaterThan(0);
    popKernel.stepContext(producer.execContext, 5, producerId, null);
    expect(popKernel.memory.getBlock(blockId)?.handleHolders).toEqual(new Set(['QUEUE:q']));
    expect(waiter.state).toBe('READY');
    expect(carrier.state).toBe('READY');
    expect(carrier.blockedOnBehalfOfUtid).toBe(waiterUtid); // 唤醒后未收尾仍保留
    expect(waiter.execContext.pendingOp).toBe(pending); // 唤醒不清 pendingOp
    expect(pending.pendingResult).toBeNull(); // POP_Q 保持 null 不写块句柄

    // 外部竞争者把块抢走：收尾弹空 -> 同一 pendingOp 原地重挂回队列、pc/localVars/宿主标记全保留
    const thiefId = popKernel.createKlt(5, 'thief_pop');
    popKernel.loadScript('thief_pop', [{ op: 'POP_Q', queueName: 'q', saveAs: 'stolen' }]);
    const thief = popKernel.threads.getKse(thiefId)!;
    expect(popKernel.stepContext(thief.execContext, 5, thiefId, null)).toBe('ADVANCE');
    expect(thief.execContext.localVars.get('stolen')).toBe(blockId);

    expect(popKernel.stepContext(waiter.execContext, 5, carrierId, waiterUtid)).toBe('BLOCKED');
    expect(waiter.execContext.pendingOp).toBe(pending);
    expect(waiter.execContext.pc).toBe(0);
    expect(waiter.execContext.localVars.get('out')).toBe(99);
    expect(carrier.state).toBe('BLOCKED');
    expect(carrier.blockReason).toBe('QUEUE_WAIT');
    expect(carrier.blockedOnBehalfOfUtid).toBe(waiterUtid);
    expect(popKernel.sync.queueWaiters.get('q')).toEqual([`5:u${waiterUtid}`]); // 只挂一次不重复

    // 再次有块入队：唤醒后由恢复收尾唯一弹队列一次并写入 saveAs、更新 holderTag/holderBlocks
    producer.execContext.pc = 0;
    popKernel.stepContext(producer.execContext, 5, producerId, null);
    const secondBlockId = producer.execContext.localVars.get('buf')!;
    popKernel.stepContext(producer.execContext, 5, producerId, null);
    expect(secondBlockId).toBeGreaterThan(0);
    expect(popKernel.sync.queueWaiters.get('q') ?? []).toEqual([]); // 弹队首恰好一次

    expect(popKernel.stepContext(waiter.execContext, 5, carrierId, waiterUtid)).toBe('ADVANCE');
    expect(waiter.execContext.pendingOp).toBeNull();
    expect(waiter.execContext.pc).toBe(1);
    expect(waiter.execContext.localVars.get('out')).toBe(secondBlockId);
    expect(waiter.execContext.lastSyscallResult).toBe(secondBlockId);
    expect(carrier.blockedOnBehalfOfUtid).toBeNull(); // 收尾末尾才清零
    expect(popKernel.memory.getBlock(secondBlockId)?.handleHolders).toEqual(new Set([`5:u${waiterUtid}`]));
    expect(popKernel.memory.getHolderBlockCount(`5:u${waiterUtid}`)).toBe(holderBaseCount + 1);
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
});

function blockerUcb(kernel: Kernel, utid: number): UCB {
  return kernel.threads.getUcb(utid)!;
}

describe('A 组差异化边界补充测试（v2.5.5）', () => {
  it('backgroundDaemons 默认 true 在 tick=0 就位两个纯内核守护；传 false 使用零栈裸内核', () => {
    // 第 1 步：默认参数创建内核（对应定稿 L1823 backgroundDaemons 默认 true），检查构造刚结束 tick=0 时的守护就位情况
    const defaultKernel = new Kernel({ cpuCount: 2, totalFrames: 512 });
    expect(defaultKernel.tick).toBe(0);
    const initialKses = defaultKernel.threads.allKses();
    const findDaemon = (name: string) =>
      initialKses.find((k) => defaultKernel.processes.get(k.pid)?.programName === name && k.model === 'KTHREAD');
    const flushDaemon = findDaemon('kflushd');
    const reclaimDaemon = findDaemon('kreclaimd');
    expect(flushDaemon).toBeDefined();
    expect(reclaimDaemon).toBeDefined();
    // 第 2 步：核对守护符合 KTHREAD 铁律（isKernelProcess=true、userStackBlockId=0、占 4 片内核栈）
    for (const daemon of [flushDaemon!, reclaimDaemon!]) {
      expect(daemon.userStackBlockId).toBe(0);
      expect(defaultKernel.processes.get(daemon.pid)!.isKernelProcess).toBe(true);
      expect(defaultKernel.memory.getBlock(daemon.kernelStackBlockId)!.pfns.length).toBe(4);
    }

    // 第 3 步：backgroundDaemons=false 必须给全回收测试留出零栈基线的裸内核夹具
    const bareKernel = new Kernel({ cpuCount: 2, totalFrames: 512, backgroundDaemons: false });
    expect(bareKernel.threads.allKses()).toHaveLength(0);
    expect(bareKernel.processes.all()).toHaveLength(0);
    expect(bareKernel.getMetricsSnapshot().kernelStackPagesUsed).toBe(0);
  });

  it('非阻塞 IO_READ 缓存未命中返回 EAGAIN(-11)，不进入 DISK_IO 阻塞且不提交磁盘请求', () => {
    const kernel = new Kernel({ cpuCount: 1, totalFrames: 256, backgroundDaemons: false });
    const pcb = kernel.createProcess('nb_app', 61, 5, { pureCarrier: true });
    kernel.terminateKse(pcb.kseIds[0]!); // 终止主 KSE，避免干扰对单一执行流 I/O 中断计数的观察
    const script: MicroInstr[] = [
      { op: 'OPEN', fileKey: 'nb_uncached_unique_file', saveFdAs: 'fd' },
      { op: 'IO_READ', fdVar: 'fd', size: 4096, nonBlock: true, saveResultAs: 'nbRet' },
      { op: 'LOOP', times: 60, body: [{ op: 'TOUCH', varName: 'z' }] },
    ];
    kernel.loadScript('nb_script', script);
    const kseId = kernel.createKlt(61, 'nb_script');
    const kse = kernel.threads.getKse(kseId)!;

    // 逐 tick 推进并记录是否曾落入 DISK_IO 阻塞及结果写入时刻
    let sawDiskIoBlock = false;
    let sawResultTick = -1;
    for (let t = 0; t < 400; t += 1) {
      kernel.step(1);
      if (kse.blockReason === 'DISK_IO') sawDiskIoBlock = true;
      if (kse.execContext.localVars.has('nbRet') && sawResultTick === -1) sawResultTick = t;
    }

    // 定稿 L363：nonBlock=true 未命中直接返回 EAGAIN(-11)，不分配新缓存块、不提交磁盘 I/O（所以 IRQ1 中断数应保持 0）
    expect(sawDiskIoBlock).toBe(false);
    expect(sawResultTick).toBeGreaterThanOrEqual(0);
    expect(kse.execContext.localVars.get('nbRet')).toBe(-11);
    expect(kernel.getMetricsSnapshot().interruptCount).toBe(0);
    expect(kernel.verify()).toEqual([]);
  });

  it('pinUserBuf=true 搭配 nonBlock=true 强制阻塞到 IRQ1，完成后 dmaPinCount 精确归零', () => {
    const kernel = new Kernel({ cpuCount: 1, totalFrames: 256, backgroundDaemons: false });
    const pcb = kernel.createProcess('dma_app', 62, 5, { pureCarrier: true });
    kernel.terminateKse(pcb.kseIds[0]!);
    const script: MicroInstr[] = [
      { op: 'OPEN', fileKey: 'dma_pin_file_a', saveFdAs: 'fd' },
      { op: 'MALLOC', size: 8192, saveAs: 'buf' },
      { op: 'IO_READ', fdVar: 'fd', size: 8192, nonBlock: true, pinUserBuf: true, userBufVar: 'buf', saveResultAs: 'doneRet' },
      { op: 'LOOP', times: 40, body: [{ op: 'TOUCH', varName: 'z' }] },
    ];
    kernel.loadScript('dma_script', script);
    const kseId = kernel.createKlt(62, 'dma_script');
    const kse = kernel.threads.getKse(kseId)!;

    // 记录申请到的用户缓冲块 ID、期间最大钉页计数以及是否进入过磁盘阻塞
    let bufBlockId = 0;
    let maxPinCount = 0;
    let sawDiskIoBlock = false;
    for (let t = 0; t < 600; t += 1) {
      kernel.step(1);
      if (bufBlockId === 0 && kse.execContext.localVars.has('buf')) {
        bufBlockId = Number(kse.execContext.localVars.get('buf'));
      }
      if (bufBlockId > 0) {
        maxPinCount = Math.max(maxPinCount, kernel.memory.getBlock(bufBlockId)!.dmaPinCount);
      }
      if (kse.blockReason === 'DISK_IO') sawDiskIoBlock = true;
    }

    // 定稿 L363：pinUserBuf=true 且缓冲句柄有效时忽略 nonBlock=true 强制阻塞；IRQ1 后解钉次数必须与钉页次数对称归零
    expect(bufBlockId).toBeGreaterThan(0);
    expect(sawDiskIoBlock).toBe(true);
    expect(maxPinCount).toBe(1);
    expect(kernel.memory.getBlock(bufBlockId)!.dmaPinCount).toBe(0);
    expect(kse.execContext.localVars.has('doneRet')).toBe(true);
    expect(kernel.verify()).toEqual([]);
  });

  it('DMA 发起 ULT 在 IRQ1 完成前中途退出：解钉与延迟回收不遗漏、宿主 KSE 不被永久卡死', () => {
    const kernel = new Kernel({ cpuCount: 1, totalFrames: 256, backgroundDaemons: false });
    const pcb = kernel.createProcess('dma_exit_app', 63, 5, { pureCarrier: true });
    const hostId = pcb.kseIds[0]!;
    const host = kernel.threads.getKse(hostId)!;
    host.ultDispatcherPid = 63;
    const script: MicroInstr[] = [
      { op: 'OPEN', fileKey: 'dma_pin_file_exit', saveFdAs: 'fd' },
      { op: 'MALLOC', size: 8192, saveAs: 'buf' },
      { op: 'IO_READ', fdVar: 'fd', size: 8192, nonBlock: false, pinUserBuf: true, userBufVar: 'buf', saveResultAs: 'doneRet' },
    ];
    kernel.loadScript('dma_exit_script', script);
    const utid = kernel.createUlt(63, hostId, 'dma_exit_script');
    const ucb = kernel.threads.getUcb(utid)!;

    // 推进到 ULT 真正进入磁盘 DMA 阻塞态（拿到缓冲块 ID），然后在 IRQ1 前终止该发起者
    let bufBlockId = 0;
    let startedIo = false;
    for (let t = 0; t < 300; t += 1) {
      kernel.step(1);
      if (bufBlockId === 0 && ucb.execContext.localVars.has('buf')) {
        bufBlockId = Number(ucb.execContext.localVars.get('buf'));
      }
      if (ucb.blockReason === 'DISK_IO') {
        startedIo = true;
        break;
      }
    }
    expect(startedIo).toBe(true);
    kernel.terminateUcb(utid);
    kernel.step(400); // 留出充足时间让原磁盘请求到期、IRQ1 完成解钉并处理延迟回收

    const block = kernel.memory.getBlock(bufBlockId);
    if (block) expect(block.dmaPinCount).toBe(0);
    expect(kernel.memory.getDeferredBlockCount()).toBe(0);
    // 宿主不得持续指向一个已退出 UCB 并永久停留在连带阻塞中
    expect(host.state === 'BLOCKED' && host.blockedOnBehalfOfUtid === utid).toBe(false);
    expect(kernel.verify()).toEqual([]);
  });

  it('KSE 单独在核上执行 YIELD：不新增内核切换计数与切换债务（定稿 L1839）', () => {
    const kernel = new Kernel({ cpuCount: 1, quantumTicks: 20, totalFrames: 128, backgroundDaemons: false });
    const pcb = kernel.createProcess('y_app', 64, 5, { pureCarrier: true });
    kernel.terminateKse(pcb.kseIds[0]!); // 保证无任何其它就绪 KSE 竞争
    kernel.loadScript('y_script', [
      { op: 'LOOP', times: 80, body: [{ op: 'TOUCH', varName: 'y' }, { op: 'YIELD' }] },
    ]);
    const kseId = kernel.createKlt(64, 'y_script');
    const kse = kernel.threads.getKse(kseId)!;
    for (let t = 0; t < 80 && kse.kernelDebtTicks > 0; t += 1) kernel.step(1);
    expect(kse.kernelDebtTicks).toBe(0);

    // 定稿 L1839：KSE 执行 YIELD 让出剩余预算但不进内核切换计数；无竞争者时债务和切换数均不应增加
    const switchCountBefore = kernel.getMetricsSnapshot().contextSwitchCount;
    const debtTotalBefore = kernel.getMetricsSnapshot().kernelDebtTicksTotal;
    kernel.step(400);
    expect(kernel.getMetricsSnapshot().contextSwitchCount).toBe(switchCountBefore);
    expect(kernel.getMetricsSnapshot().kernelDebtTicksTotal).toBe(debtTotalBefore);
    expect(kernel.verify()).toEqual([]);
  });

  it('双 Kernel 实例并发零串扰：交替 step 与独立连续 step 的指标快照完全一致', () => {
    // 第 1 步：同一执行序列分别用“两实例交替逐 tick 推进”和“各自一次性连续推进”跑两遍，快照必须逐字节一致
    const runPair = (interleave: boolean): string => {
      const first = new Kernel({ cpuCount: 2, totalFrames: 512, rootSeed: 777 });
      const second = new Kernel({ cpuCount: 2, totalFrames: 512, rootSeed: 777 });
      first.createProcess('pa', 100, 5);
      second.createProcess('pb', 100, 5);
      first.loadScript('spin', [{ op: 'LOOP', times: 3000, body: [{ op: 'TOUCH', varName: 'x' }] }]);
      second.loadScript('spin', [{ op: 'LOOP', times: 3000, body: [{ op: 'TOUCH', varName: 'x' }] }]);
      first.createKlt(100, 'spin');
      second.createKlt(100, 'spin');
      if (interleave) {
        for (let t = 0; t < 300; t += 1) {
          first.step(1);
          second.step(1);
        }
      } else {
        first.step(300);
        second.step(300);
      }
      return JSON.stringify([first.getMetricsSnapshot(), second.getMetricsSnapshot()]);
    };
    expect(runPair(true)).toBe(runPair(false));

    // 第 2 步：一个实例推进 500 tick，绝不改变另一个未推进实例的指标快照（禁全局可变状态）
    const idleKernel = new Kernel({ cpuCount: 2, totalFrames: 512, rootSeed: 42 });
    const busyKernel = new Kernel({ cpuCount: 2, totalFrames: 512, rootSeed: 99 });
    busyKernel.createProcess('ba', 5, 5);
    busyKernel.step(500);
    const freshKernel = new Kernel({ cpuCount: 2, totalFrames: 512, rootSeed: 42 });
    expect(idleKernel.getMetricsSnapshot()).toEqual(freshKernel.getMetricsSnapshot());
  });

  it('互斥锁排队等待者中途退出不污染等待队列：锁正常移交给存活等待者，无死锁、无误报孤儿锁', () => {
    // 第 1 步：纯 SyncIpc 单元级验证——退出者从互斥锁、信号量、全局队列三类等待表同步剔除，但已持有变孤儿锁的队列不受影响
    const sync = new SyncIpc();
    expect(sync.lock(1, 'm', '1:10')).toBe(true);
    expect(sync.lock(1, 'm', '1:11')).toBe(false);
    expect(sync.lock(1, 'm', '1:12')).toBe(false);
    sync.exit('1:11', new Set()); // 队首等待者 1:11 在未持锁状态下退出
    const handoff = sync.unlock(1, 'm', '1:10');
    expect(handoff).not.toBeNull();
    expect(handoff!.next).toBe('1:12'); // 锁必须跳过热身的死标签移交给存活的 1:12
    expect(sync.getMutex('1:m')!.ownerTag).toBe('1:12');
    expect(sync.abnormalLockExitCount).toBe(0); // 1:11 未持锁退出，绝不产生孤儿锁

    // 持有者 1:12 持锁退出变 ORPHANED：让存活标签 1:14 排在锁等待队列里，退出同时让 1:12 还排在信号量与消息队列上
    expect(sync.lock(1, 'm', '1:14')).toBe(false);
    sync.semInit(1, 'semA', 0);
    expect(sync.semWait(1, 'semA', '1:12')).toBe(false);
    expect(sync.semWait(1, 'semA', '1:13')).toBe(false);
    sync.waitForQueue('qA', '1:12');
    sync.exit('1:12', new Set(['1:m']));
    expect(sync.getMutex('1:m')!.state).toBe('ORPHANED');
    expect(sync.getMutex('1:m')!.waitQueue).toEqual(['1:14']); // 孤儿锁继续保留存活等待者但不唤醒
    expect(sync.semPost(1, 'semA')).toBe('1:13'); // 死标签已从信号量队列剔除，许可直达存活者 1:13
    expect(sync.dequeueQueueWaiter('qA')).toBeUndefined();

    // 第 2 步：集成级真实复现——KLT B 在 MUTEX_WAIT 期间被 terminateKse 杀掉，后面的 C 必须顺利拿锁退出
    const kernel = new Kernel({ cpuCount: 1, quantumTicks: 200, totalFrames: 256, backgroundDaemons: false });
    const pcb = kernel.createProcess('lock_exit_app', 71, 5, { pureCarrier: true });
    kernel.terminateKse(pcb.kseIds[0]!);
    kernel.loadScript('lock_hold_s', [
      { op: 'LOCK', mutexName: 'm' },
      { op: 'LOOP', times: 1000, body: [{ op: 'TOUCH', varName: 'h' }] },
      { op: 'UNLOCK', mutexName: 'm' },
      { op: 'EXIT' },
    ]);
    kernel.loadScript('lock_wait_b', [{ op: 'LOCK', mutexName: 'm' }, { op: 'EXIT' }]);
    kernel.loadScript('lock_wait_c', [
      { op: 'LOCK', mutexName: 'm' },
      { op: 'TOUCH', varName: 'critical' },
      { op: 'UNLOCK', mutexName: 'm' },
      { op: 'EXIT' },
    ]);
    kernel.createKlt(71, 'lock_hold_s');
    const bId = kernel.createKlt(71, 'lock_wait_b');
    const cId = kernel.createKlt(71, 'lock_wait_c');
    const bKse = kernel.threads.getKse(bId)!;

    // 捕获 B 恰好进入 MUTEX_WAIT 的时刻并将其终止（B 此时未持锁，只排在互斥锁等待队列里）
    let killedWaitingB = false;
    for (let t = 0; t < 300; t += 1) {
      kernel.step(1);
      if (bKse.state === 'BLOCKED' && bKse.blockReason === 'MUTEX_WAIT') {
        kernel.terminateKse(bId);
        killedWaitingB = true;
        break;
      }
    }
    expect(killedWaitingB).toBe(true);
    kernel.step(2000); // 足够时间让持锁者完成循环解锁、唤醒 C 完成临界区并退出

    expect(kernel.threads.getKse(cId)!.state).toBe('TERMINATED');
    expect(kernel.getMetricsSnapshot().abnormalLockExitCount).toBe(0);
    expect(kernel.getMetricsSnapshot().invalidLockOpCount).toBe(0);
    expect(kernel.verify()).toEqual([]);
  });

  it('多核高竞争下互斥锁压力与跨进程同名锁隔离：全部 KLT 有限时间内完成临界区退出，无饥饿死锁', () => {
    // 4 核 + 两个进程，每个进程 4 个 KLT，全部争用本进程内名为 'cs' 的同名锁（检验 ${pid}:${name} 作用域在高并发下严格隔离）
    const kernel = new Kernel({ cpuCount: 4, quantumTicks: 20, totalFrames: 1024, backgroundDaemons: false });
    const procs = [kernel.createProcess('cs_p1', 81, 5), kernel.createProcess('cs_p2', 82, 5)];
    const kseIds: number[] = [];
    const criticalScript: MicroInstr[] = [
      { op: 'LOOP', times: 30, body: [
        { op: 'LOCK', mutexName: 'cs' },
        { op: 'TOUCH', varName: 'sharedCounter' },
        { op: 'UNLOCK', mutexName: 'cs' },
      ] },
      { op: 'EXIT' },
    ];
    kernel.loadScript('cs_worker', criticalScript);
    for (const p of procs) {
      // 终止各进程默认主 KSE 对临界区锁统计的干扰（主 KSE 跑默认脚本不持 'cs'，保留也不影响锁，但明确终止减少噪声）
      for (const mk of p.kseIds) kernel.terminateKse(mk);
      for (let i = 0; i < 4; i += 1) kseIds.push(kernel.createKlt(p.pid, 'cs_worker'));
    }

    // 预算内推进直到 8 个 KLT 全部退出（若出现死锁、饥饿或锁丢失，预算耗尽仍有 KLT 未 TERMINATED）
    let elapsed = 0;
    for (; elapsed < 15000; elapsed += 50) {
      const allDone = kseIds.every((id) => kernel.threads.getKse(id)!.state === 'TERMINATED');
      if (allDone) break;
      kernel.step(50);
    }
    const states = kseIds.map((id) => kernel.threads.getKse(id)!.state);
    expect(states.every((s) => s === 'TERMINATED')).toBe(true);
    expect(kernel.getMetricsSnapshot().abnormalLockExitCount).toBe(0);
    // 每次 UNLOCK 都必须是合法持有者调用：若锁被错误移交或串到别的进程同名锁，这里会大于 0
    expect(kernel.getMetricsSnapshot().invalidLockOpCount).toBe(0);
    // 两个进程各自独立的 'cs' 锁最终都应处于空闲 FREE 状态，不残留持有标签
    expect(kernel.processes.get(81)!.state).toBe('TERMINATED');
    expect(kernel.processes.get(82)!.state).toBe('TERMINATED');
    expect(kernel.verify()).toEqual([]);
  });

  it('ULT 按 5 tick 子时间片轮转只增加 ultSwitchCount、绝不增加内核 contextSwitchCount', () => {
    // 单核上只有一个宿主载体，绑定 3 个纯计算 ULT，使第一级调度器始终无其它 KSE 竞争者
    const kernel = new Kernel({ cpuCount: 1, quantumTicks: 20, totalFrames: 512, backgroundDaemons: false });
    const pcb = kernel.createProcess('ult_rr_host', 110, 5, { pureCarrier: true });
    const host = kernel.threads.getKse(pcb.kseIds[0]!)!;
    host.ultDispatcherPid = 110;
    kernel.loadScript('ult_rr_spin', [{ op: 'LOOP', times: 2000, body: [{ op: 'TOUCH', varName: 'a' }] }]);
    const utids = [0, 1, 2].map(() => kernel.createUlt(110, host.kseId, 'ult_rr_spin'));
    kernel.step(30); // 越过初始落核与创建债，进入稳定轮转阶段

    const csBefore = kernel.getMetricsSnapshot().contextSwitchCount;
    const usBefore = kernel.getMetricsSnapshot().ultSwitchCount;
    kernel.step(300);
    // 300 tick / 5 tick 子时间片理论轮转约 60 次；宿主一直在同一核上，第一级上下文切换数增量必须为 0
    expect(kernel.getMetricsSnapshot().ultSwitchCount - usBefore).toBeGreaterThan(30);
    expect(kernel.getMetricsSnapshot().contextSwitchCount - csBefore).toBe(0);
    expect(utids.every((id) => kernel.threads.getUcb(id)!.execContext.pc > 10)).toBe(true);
    expect(kernel.verify()).toEqual([]);
  });

  it('Fiber 不适用 5 tick 子时间片：不主动 YIELD 时即使远超 5 tick 也绝不切换到其它 Fiber', () => {
    // 与 ULT 5 tick 轮转相对照：Fiber 永不定时抢占，只认主动 YIELD / 阻塞 / 终止
    const kernel = new Kernel({ cpuCount: 1, quantumTicks: 20, totalFrames: 512, backgroundDaemons: false });
    const pcb = kernel.createProcess('fib_sticky', 111, 5, { pureCarrier: true });
    const host = kernel.threads.getKse(pcb.kseIds[0]!)!;
    host.ultDispatcherPid = 111;
    kernel.loadScript('fib_stubborn', [
      { op: 'LOOP', times: 30, body: [{ op: 'TOUCH', varName: 'a' }] },
      { op: 'YIELD' },
    ]);
    kernel.loadScript('fib_next', [{ op: 'TOUCH', varName: 'b' }, { op: 'YIELD' }]);
    const f1 = kernel.threads.getUcb(kernel.createFiber(111, host.kseId, 'fib_stubborn'))!;
    const f2 = kernel.threads.getUcb(kernel.createFiber(111, host.kseId, 'fib_next'))!;

    // 推进 20 tick（已远超 5 tick 子时间片 4 倍），f1 尚未到第 30 个 TOUCH 后的 YIELD，f2 的 pc 必须保持 0
    kernel.step(20);
    expect(f1.execContext.pc).toBeGreaterThan(5);
    expect(f2.execContext.pc).toBe(0);
    expect(f1.userStackBlockId).toBe(0);
    expect(f2.userStackBlockId).toBe(0);

    kernel.step(200); // f1 后续 YIELD 后 f2 获得运行机会
    expect(f2.execContext.pc).toBeGreaterThan(0);
    expect(kernel.verify()).toEqual([]);
  });

  it('队列块移交后发送方退出不误回收：跨进程共享块与同进程私有块均能由接收者正常持有', () => {
    // 场景 A：跨进程共享块——发送 KLT 把 MALLOC{shared:true} 推入队列后立刻 EXIT，块所有权已转 QUEUE: 标签，不能被发送方退出回收带走
    const kA = new Kernel({ cpuCount: 2, quantumTicks: 20, totalFrames: 512, backgroundDaemons: false });
    kA.loadScript('q_send_shared', [
      { op: 'MALLOC', size: 512, shared: true, saveAs: 'b' },
      { op: 'PUSH_Q', queueName: 'qShared', varName: 'b' },
      { op: 'EXIT' },
    ]);
    kA.loadScript('q_recv_shared', [
      { op: 'POP_Q', queueName: 'qShared', saveAs: 'got' },
      { op: 'LOOP', times: 20, body: [{ op: 'TOUCH', varName: 'got' }] },
      { op: 'EXIT' },
    ]);
    kA.createProcess('send_p', 112, 5, { pureCarrier: true });
    kA.createProcess('recv_p', 113, 5, { pureCarrier: true });
    const senderId = kA.createKlt(112, 'q_send_shared');
    kA.createKlt(113, 'q_recv_shared');
    kA.step(600);
    const receiverKse = kA.threads.allKses().find((s) => s.pid === 113 && s.execContext.localVars.has('got'))!;
    const sharedId = Number(receiverKse.execContext.localVars.get('got') ?? 0);
    expect(kA.threads.getKse(senderId)!.state).toBe('TERMINATED');
    expect(sharedId).toBeGreaterThan(0);
    expect(kA.memory.getBlock(sharedId)).not.toBeNull();
    expect(kA.verify()).toEqual([]);

    // 场景 B：同进程私有块——发送线程 EXIT 只回收自身栈与自持业务块，已推入队列并转交同进程接收线程的块保持有效
    const kB = new Kernel({ cpuCount: 1, quantumTicks: 20, totalFrames: 512, backgroundDaemons: false });
    kB.loadScript('q_send_priv', [
      { op: 'MALLOC', size: 512, saveAs: 'b' },
      { op: 'PUSH_Q', queueName: 'qPriv', varName: 'b' },
      { op: 'EXIT' },
    ]);
    kB.loadScript('q_recv_priv', [{ op: 'POP_Q', queueName: 'qPriv', saveAs: 'got' }]);
    kB.createProcess('intra_p', 114, 5, { pureCarrier: true });
    const aId = kB.createKlt(114, 'q_send_priv');
    const bId = kB.createKlt(114, 'q_recv_priv');
    kB.step(600);
    const privId = Number(kB.threads.getKse(bId)!.execContext.localVars.get('got') ?? 0);
    expect(kB.threads.getKse(aId)!.state).toBe('TERMINATED');
    expect(privId).toBeGreaterThan(0);
    expect(kB.memory.getBlock(privId)).not.toBeNull();
    expect(kB.verify()).toEqual([]);
  });

  it('非定时阻塞 MUTEX_WAIT 的 blockUntilTick=-1 不会被定时器到期扫描（wakeExpired）误唤醒', () => {
    const kernel = new Kernel({ cpuCount: 1, quantumTicks: 20, totalFrames: 512, backgroundDaemons: false });
    kernel.createProcess('same_lock_p', 115, 5, { pureCarrier: true });
    kernel.loadScript('hold_never_rel', [
      { op: 'LOCK', mutexName: 'never' },
      { op: 'LOOP', times: 2000, body: [{ op: 'TOUCH', varName: 'z' }] },
    ]);
    kernel.loadScript('wait_never_wake', [
      { op: 'LOCK', mutexName: 'never' },
      { op: 'TOUCH', varName: 'z' },
    ]);
    // 必须同处一个 pid 才会争用 ${pid}:never 同一把进程内锁
    kernel.createKlt(115, 'hold_never_rel');
    const waiterId = kernel.createKlt(115, 'wait_never_wake');
    const waiter = kernel.threads.getKse(waiterId)!;
    kernel.step(100);
    expect(waiter.state).toBe('BLOCKED');
    expect(waiter.blockReason).toBe('MUTEX_WAIT');
    const pcBlocked = waiter.execContext.pc;
    kernel.step(500);
    expect(waiter.state).toBe('BLOCKED');
    expect(waiter.blockReason).toBe('MUTEX_WAIT');
    expect(waiter.blockUntilTick).toBe(-1);
    expect(waiter.execContext.pc).toBe(pcBlocked);
    expect(kernel.verify()).toEqual([]);
  });

  // 构造独立 Scheduler 级测试用 KSE（不经过内核创建债，直接观察调度选择、切核数与状态迁移）。
  function makeBareKse(kseId: number, priority: number): KSE {
    return {
      kseId,
      pid: 1,
      model: 'KLT',
      state: 'READY',
      priority,
      cpuId: -1,
      remainingQuantumTicks: 0,
      kernelDebtTicks: 0,
      blockReason: null,
      blockUntilTick: -1,
      blockedOnBehalfOfUtid: null,
      waitingMutexId: null,
      heldMutexIds: new Set(),
      kernelStackBlockId: 1,
      userStackBlockId: 2,
      execContext: {
        pc: 0,
        currentFunc: 'main',
        localVars: new Map(),
        callFrames: [],
        pendingOp: null,
        nextOpSeq: 0,
        logicalTaskOrdinal: kseId,
        siteCallCounts: new Map(),
        currentAllocRefTick: 0,
        lastSyscallResult: 0,
        rngState: kseId,
      },
      ultDispatcherPid: null,
      worldDriven: false,
    };
  }

  it('多核 PRIORITY 限量精准抢占：单高优只切一核，多候选优先让最低优先级槽位且有空槽不超抢', () => {
    // 场景 1：4 核都在跑优先级 5，仅到来 1 个优先级 1 就绪任务 -> 只能切 1 次，其余 3 个运行核保持不动。
    const s1 = new Scheduler(4, 20, 'PRIORITY');
    const run1 = [1, 2, 3, 4].map((id) => makeBareKse(id, 5));
    for (const k of run1) s1.enqueue(k);
    s1.scheduleDetailed(run1);
    const csBefore1 = s1.contextSwitchCount;
    const hi1 = makeBareKse(5, 1);
    const all1 = [...run1, hi1];
    s1.enqueue(hi1);
    const r1 = s1.scheduleDetailed(all1);
    expect(r1.switchedIn.map((k) => k.kseId)).toEqual([5]);
    expect(s1.contextSwitchCount - csBefore1).toBe(1);
    expect(r1.selected.map((k) => k.priority).sort((a, b) => a - b)).toEqual([1, 5, 5, 5]);
    expect(run1.filter((k) => k.state === 'RUNNING')).toHaveLength(3);
    expect(run1.filter((k) => k.state === 'READY')).toHaveLength(1);

    // 场景 2：4 核运行优先级分别为 [2, 7, 5, 9]（依次落在 cpu0~3），同时到来 2 个就绪任务（prio=1、prio=3）。
    // 应恰好抢占最低优先级的 cpu3(prio9) 给 prio1、次低优先级的 cpu1(prio7) 给 prio3，共切 2 次。
    const s2 = new Scheduler(4, 20, 'PRIORITY');
    const run2 = [2, 7, 5, 9].map((prio, idx) => makeBareKse(101 + idx, prio));
    for (const k of run2) s2.enqueue(k);
    s2.scheduleDetailed(run2);
    const csBefore2 = s2.contextSwitchCount;
    const hiA = makeBareKse(105, 1);
    const hiB = makeBareKse(106, 3);
    s2.enqueue(hiA);
    s2.enqueue(hiB);
    const r2 = s2.scheduleDetailed([...run2, hiA, hiB]);
    expect(s2.contextSwitchCount - csBefore2).toBe(2);
    expect(r2.selected.map((k) => k.kseId).sort((a, b) => a - b)).toEqual([101, 103, 105, 106]);
    expect(run2[1]!.state).toBe('READY'); // 原 prio=7 被 prio=3 替换
    expect(run2[3]!.state).toBe('READY'); // 原 prio=9 被 prio=1 替换
    // 稳定后不变量：所有 RUNNING 的优先级均不劣于任何剩余 READY 的优先级。
    const maxRunningPrio = Math.max(...r2.selected.map((k) => k.priority));
    const readyLeft = [...run2, hiA, hiB].filter((k) => k.state === 'READY');
    expect(readyLeft.every((k) => k.priority >= maxRunningPrio)).toBe(true);

    // 场景 3：存在空闲 CPU 槽位时，高优就绪任务直接填空槽，不发生任何真实切换。
    const s3 = new Scheduler(4, 20, 'PRIORITY');
    const run3 = [makeBareKse(201, 5), makeBareKse(202, 5)];
    for (const k of run3) s3.enqueue(k);
    s3.scheduleDetailed(run3);
    const csBefore3 = s3.contextSwitchCount;
    const extra = [makeBareKse(203, 1), makeBareKse(204, 1)];
    for (const k of extra) s3.enqueue(k);
    const r3 = s3.scheduleDetailed([...run3, ...extra]);
    expect(r3.switchedIn).toEqual([]);
    expect(s3.contextSwitchCount - csBefore3).toBe(0);
    expect(r3.selected).toHaveLength(4);
  });

  it('setCpuCount 缩容回收被裁核上的孤儿 RUNNING，Kernel.configure 轻量缩容后所有线程仍在有效核上轮转', () => {
    // 独立 Scheduler 级：缩容 4 -> 2 后持续调度，断言没有 RUNNING 落在 >=2 号核，且全部 6 个任务都轮转得到执行机会。
    const s = new Scheduler(4, 2, 'RR');
    const kses = [1, 2, 3, 4, 5, 6].map((id) => makeBareKse(id, 5));
    for (const k of kses) s.enqueue(k);
    s.schedule(kses);
    s.setCpuCount(2);
    const ranAfterShrink = new Set<number>();
    for (let step = 0; step < 60; step += 1) {
      // schedule 接口本身不扣预算（由内核主循环按实际执行扣减），此处模拟主循环扣减后经 tick 重排到期 KSE。
      for (const k of kses) {
        if (k.state === 'RUNNING') k.remainingQuantumTicks -= 1;
      }
      s.tick(kses);
      const selected = s.schedule(kses);
      expect(selected.length).toBeLessThanOrEqual(2);
      for (const k of selected) ranAfterShrink.add(k.kseId);
      for (const k of kses) {
        if (k.state === 'RUNNING') {
          expect(k.cpuId).toBeGreaterThanOrEqual(0);
          expect(k.cpuId).toBeLessThan(2);
        }
      }
    }
    expect(ranAfterShrink.size).toBe(6);

    // 真实内核轻量热更新路径：configure({ cpuCount: 2 }) 直接调用 scheduler.setCpuCount，不重建进程与内存。
    const k = new Kernel({ cpuCount: 4, quantumTicks: 5, totalFrames: 512, backgroundDaemons: false, schedulerAlgorithm: 'RR' });
    k.loadScript('prio_spin', [{ op: 'LOOP', times: 5000, body: [{ op: 'TOUCH', varName: 'x' }] }]);
    k.createProcess('shrink_host', 951, 5, { pureCarrier: true });
    const ids = Array.from({ length: 6 }, () => k.createKlt(951, 'prio_spin'));
    k.step(10);
    k.configure({ cpuCount: 2 });
    for (let t = 0; t < 40; t += 1) {
      k.step(1);
      for (const kse of k.threads.allKses()) {
        if (kse.state === 'RUNNING' && !kse.worldDriven) {
          expect(kse.cpuId).toBeGreaterThanOrEqual(0);
          expect(kse.cpuId).toBeLessThan(2);
        }
      }
    }
    k.step(160);
    for (const id of ids) {
      const kse = k.threads.getKse(id)!;
      expect(kse.state).not.toBe('TERMINATED');
      expect(kse.execContext.pc).toBeGreaterThan(20);
    }
    expect(k.verify()).toEqual([]);
  });

  it('deriveState 空子状态不误判 TERMINATED 且不写 exitTick（覆盖 S6 纯世界通道业务进程回归）', () => {
    const k = new Kernel({ cpuCount: 2, totalFrames: 256, backgroundDaemons: false });
    const pcb = k.createProcess('state_probe', 960, 5, { pureCarrier: true });
    // 派生优先级矩阵：RUNNING > READY > NEW > BLOCKED > TERMINATED。
    expect(k.processes.deriveState(pcb.pid, ['BLOCKED', 'NEW'], 10)).toBe('NEW');
    expect(k.processes.deriveState(pcb.pid, ['TERMINATED', 'BLOCKED'], 11)).toBe('BLOCKED');
    expect(k.processes.deriveState(pcb.pid, ['READY', 'BLOCKED'], 12)).toBe('READY');
    expect(k.processes.deriveState(pcb.pid, ['RUNNING', 'READY'], 13)).toBe('RUNNING');
    expect(pcb.exitTick).toBeNull();

    // 空子流列表：保持当前进程状态、不写退出时刻。
    expect(k.processes.deriveState(pcb.pid, [], 14)).toBe('RUNNING');
    expect(pcb.exitTick).toBeNull();

    // 非空全终止才写 exitTick，且重复派生幂等不覆盖首次退出 tick。
    expect(k.processes.deriveState(pcb.pid, ['TERMINATED', 'TERMINATED'], 20)).toBe('TERMINATED');
    expect(pcb.exitTick).toBe(20);
    k.processes.deriveState(pcb.pid, ['TERMINATED'], 99);
    expect(pcb.exitTick).toBe(20);

    // 真实 S6 回归：pid=701 唯一业务进程的主 KSE 被标为 worldDriven 世界通道代表，内核状态汇总传空数组时不得误判进程退出。
    const s6 = new Kernel({ scenarioId: 'S6', rootSeed: 2026001 });
    s6.step(300);
    const biz = s6.processes.get(701)!;
    expect(biz).toBeDefined();
    expect(biz.exitTick).toBeNull();
    expect(biz.state).not.toBe('TERMINATED');
    expect(s6.threads.byPid(701).some((item) => item.worldDriven && item.state !== 'TERMINATED')).toBe(true);
    expect(s6.verify()).toEqual([]);
  });

  it('test_workload_kinds_behavior_and_split_io', () => {
    // 方案 §12.1 A 组必测项：7 类负载各在独立 8 核 G4 内核跑满 3000 tick，校验磁盘/网络阻塞分离与各自行为特征。
    const specs: Array<{ kind: WorkloadKind; model: 'KLT' | 'ULT' | 'LWP'; threads: number; lwpN: number; priority: number }> = [
      { kind: 'IO_HEAVY', model: 'KLT', threads: 2, lwpN: 2, priority: 4 },
      { kind: 'NET_SESSION', model: 'LWP', threads: 8, lwpN: 2, priority: 4 },
      { kind: 'CPU_HEAVY', model: 'KLT', threads: 2, lwpN: 2, priority: 5 },
      { kind: 'INTERACTIVE', model: 'ULT', threads: 4, lwpN: 1, priority: 3 },
      { kind: 'BATCH', model: 'LWP', threads: 8, lwpN: 2, priority: 6 },
      { kind: 'DAEMON', model: 'KLT', threads: 4, lwpN: 2, priority: 5 },
      { kind: 'REALTIME', model: 'KLT', threads: 2, lwpN: 2, priority: 1 },
    ];
    for (const spec of specs) {
      const k = new Kernel({ rootSeed: 7, cpuCount: 8, policyGroup: 'G4_OURS', backgroundDaemons: false });
      const fn = `wl_test_${spec.kind.toLowerCase()}`;
      k.loadScript(fn, getWorkloadTemplate(spec.kind));
      const pid = 6101;
      k.createProcess(`${spec.kind}_proc`, pid, spec.priority, {
        role: spec.kind === 'DAEMON' ? 'DAEMON' : 'APP',
        workloadKind: spec.kind,
        pureCarrier: true,
        skipUserStackOnMain: true,
        mainScriptFunc: 'host_idle_loop',
      });
      const host = k.threads.byPid(pid)[0]!.kseId;
      if (spec.model === 'KLT') {
        for (let i = 0; i < spec.threads; i += 1) k.createKlt(pid, fn);
      } else if (spec.model === 'ULT') {
        for (let i = 0; i < spec.threads; i += 1) k.createUlt(pid, host, fn);
      } else {
        const carriers: number[] = [];
        for (let i = 0; i < spec.lwpN; i += 1) {
          const cid = k.spawnLwp(pid, fn);
          if (cid > 0) carriers.push(cid);
        }
        const list = carriers.length > 0 ? carriers : [host];
        for (let i = 0; i < spec.threads; i += 1) {
          k.createUlt(pid, list[i % list.length] ?? host, fn);
        }
      }
      // KLT 与 LWP 的工作流各自拥有独立 KSE/载体 KSE：终止纯睡眠占位的宿主主 KSE，使窗口统计只针对真正干活的执行流，
      // 与 02 内 PRIORITY 用例清理主 KSE 的做法一致。ULT 是 M:1 绑定宿主模型，必须保留宿主 KSE 驱动 UCB。
      if (spec.model !== 'ULT') k.terminateKse(host);
      k.step(3000);

      const profile = k.policy.getBehaviorProfileForPid(pid);
      expect(profile).not.toBeNull();
      const p = profile!;
      const pcb = k.processes.get(pid)!;
      const liveKses = k.threads.byPid(pid).filter((x) => x.state !== 'TERMINATED').length;
      const liveUcbs = k.threads.ucbsByPid(pid).filter((x) => x.state !== 'TERMINATED').length;
      expect(k.verify()).toEqual([]);

      if (spec.kind === 'IO_HEAVY') {
        // 磁盘重 I/O：规格要求 diskIoBlockedPermille >= 600（实测 1000）
        expect(p.diskIoBlockedPermille).toBeGreaterThanOrEqual(600);
        expect(p.netBlockedPermille).toBe(0);
        expect(liveKses).toBeGreaterThanOrEqual(1);
      } else if (spec.kind === 'NET_SESSION') {
        // 网络长等会话：netBlockedPermille 高（实测 1000）、不被磁盘占用、不被误判为磁盘短寿批
        expect(p.netBlockedPermille).toBeGreaterThanOrEqual(500);
        expect(p.netBlockedPermille).toBeGreaterThan(p.diskIoBlockedPermille);
        expect(p.diskIoBlockedPermille).toBe(0);
        expect(k.policy.getBehaviorTagForPid(pid)).not.toBe('BT_IO_HEAVY_TRANSIENT');
        expect(liveUcbs).toBeGreaterThan(0);
      } else if (spec.kind === 'CPU_HEAVY') {
        expect(p.diskIoBlockedPermille).toBe(0);
        expect(p.netBlockedPermille).toBe(0);
        expect(pcb.cpuTimeUsedTicks).toBeGreaterThan(2000);
      } else if (spec.kind === 'INTERACTIVE') {
        expect(p.diskIoBlockedPermille).toBe(0);
        expect(p.netBlockedPermille).toBe(0);
        expect(liveUcbs).toBeGreaterThan(0);
      } else if (spec.kind === 'BATCH') {
        expect(p.diskIoBlockedPermille).toBe(0);
        expect(p.netBlockedPermille).toBe(0);
        expect(pcb.cpuTimeUsedTicks).toBeGreaterThan(2000);
      } else if (spec.kind === 'DAEMON') {
        // 常驻服务：跑满 3000 tick 后线程池仍存活、不自行退出
        expect(liveKses).toBeGreaterThanOrEqual(4);
      } else if (spec.kind === 'REALTIME') {
        expect(p.diskIoBlockedPermille).toBe(0);
        expect(p.netBlockedPermille).toBe(0);
        expect(liveKses).toBe(2);
        expect(pcb.cpuTimeUsedTicks).toBeGreaterThan(1000);
      }
    }
  });
it("exit_before_resume_compensates_unconsumed_sem_and_queue_wakeups", () => {
    // 1) POP_Q 唤醒后未弹队列前被杀：队列里剩余的块应被递补唤醒的后继等待者取走，不得“有货死等”
    {
      const k = new Kernel({ cpuCount: 1, quantumTicks: 20, totalFrames: 1024, backgroundDaemons: false, rootSeed: 42 });
      k.loadScript("pop_hold", [
        { op: "POP_Q", queueName: "q_exit_win", saveAs: "got" },
        { op: "LOOP", times: 5000, body: [{ op: "TOUCH", varName: "alive", costTicks: 1 }] },
      ]);
      k.loadScript("push_one", [
        { op: "MALLOC", size: 256, saveAs: "b" },
        { op: "PUSH_Q", queueName: "q_exit_win", varName: "b" },
      ]);
      const pcb = k.createProcess("qwin", 8100, 5, { pureCarrier: true, skipUserStackOnMain: true, mainScriptFunc: "host_idle_loop" });
      k.terminateKse(pcb.kseIds[0]!);
      const r1 = k.createKlt(8100, "pop_hold");
      const r2 = k.createKlt(8100, "pop_hold");
      k.createKlt(8100, "push_one");
      let windowHit = false;
      for (let i = 0; i < 200; i++) {
        k.step(1);
        const a1 = k.threads.getKse(r1)!, a2 = k.threads.getKse(r2)!;
        const qLen = (k.memory as unknown as { queueBuffers: Map<string, number[]> }).queueBuffers.get("q_exit_win")?.length ?? 0;
        if (qLen === 1 && a1.state === "READY" && a2.state === "BLOCKED" && (k.sync.queueWaiters.get("q_exit_win") ?? []).length === 1) {
          windowHit = true;
          break;
        }
      }
      expect(windowHit).toBe(true);
      k.terminateKse(r1);
      k.step(800);
      const a2 = k.threads.getKse(r2)!;
      expect(a2.execContext.localVars.get("got") ?? 0).toBeGreaterThan(0);
      expect((k.memory as unknown as { queueBuffers: Map<string, number[]> }).queueBuffers.get("q_exit_win")?.length ?? 0).toBe(0);
      expect(k.verify()).toEqual([]);
    }

    // 2) SEM_POST 许可移交后未消费即退出：许可退回信号量给后继等待者，既不丢失也不多发
    {
      const k = new Kernel({ cpuCount: 1, quantumTicks: 20, totalFrames: 1024, backgroundDaemons: false, rootSeed: 42 });
      k.loadScript("sem_take_once", [
        { op: "SEM_WAIT", semName: "s_exit_win" },
        { op: "MALLOC", size: 128, saveAs: "permitUsed" },
        { op: "LOOP", times: 5000, body: [{ op: "TOUCH", varName: "alive", costTicks: 1 }] },
      ]);
      k.loadScript("sem_give_once", [{ op: "SEM_POST", semName: "s_exit_win" }]);
      const pcb = k.createProcess("swin", 8300, 5, { pureCarrier: true, skipUserStackOnMain: true, mainScriptFunc: "host_idle_loop" });
      k.terminateKse(pcb.kseIds[0]!);
      k.sync.semInit(8300, "s_exit_win", 0);
      const w1 = k.createKlt(8300, "sem_take_once");
      k.createKlt(8300, "sem_give_once");
      let windowHit = false;
      for (let i = 0; i < 100; i++) {
        k.step(1);
        const a = k.threads.getKse(w1)!;
        if (a.state === "READY" && a.execContext.pendingOp !== null) { windowHit = true; break; }
      }
      expect(windowHit).toBe(true);
      k.terminateKse(w1);
      const w2 = k.createKlt(8300, "sem_take_once");
      k.step(400);
      const w2ctx = k.threads.getKse(w2)!.execContext;
      const sem = k.sync.semaphores.get("8300:s_exit_win")!;
      expect(w2ctx.localVars.get("permitUsed")).toBeGreaterThan(0);
      expect(w2ctx.pendingOp).toBeNull();
      expect(sem.count).toBe(0);
      expect(sem.waitQueue.length).toBe(0);
      expect(k.verify()).toEqual([]);
    }
  });

  it("irq2_after_acceptor_exit_before_resume_does_not_leak_fd_or_socket_buffer", () => {
    for (const model of ["KLT", "ULT"] as const) {
      const k = new Kernel({ cpuCount: 2, quantumTicks: 20, totalFrames: 1024, backgroundDaemons: false, rootSeed: 42 });
      k.loadScript("accept_blk", [
        { op: "SOCK", action: "LISTEN", saveFdAs: "lfd" },
        { op: "SOCK", action: "ACCEPT", nonBlock: false, saveFdAs: "cfd", saveResultAs: "r" },
      ]);
      k.loadScript("keep_srv", [{ op: "LOOP", times: 60000, body: [{ op: "TOUCH", varName: "y", costTicks: 5 }] }]);
      const pid = model === "KLT" ? 8501 : 8502;
      const pcb = k.createProcess("srv_" + model, pid, 5, { pureCarrier: true, skipUserStackOnMain: true, mainScriptFunc: "keep_srv" });
      let victim: number;
      if (model === "KLT") {
        victim = k.createKlt(pid, "accept_blk");
        k.createKlt(pid, "keep_srv");
      } else {
        const host = pcb.kseIds[0]!;
        victim = k.createUlt(pid, host, "accept_blk");
        k.createUlt(pid, host, "keep_srv");
      }
      for (let i = 0; i < 200; i++) {
        k.step(1);
        const br = model === "KLT" ? k.threads.getKse(victim)!.blockReason : k.threads.getUcb(victim)!.blockReason;
        if (br === "NET_POLL") break;
      }
      const fdBefore = pcb.fdTable.size;
      const sockBefore = (k.devices as unknown as { sockets: Map<number, unknown> }).sockets.size;
      const bufBefore = (k.devices as unknown as { socketBuf: Map<string, unknown> }).socketBuf.size;
      if (model === "KLT") k.terminateKse(victim); else k.terminateUcb(victim);
      k.step(120);
      expect(pcb.exitTick).toBeNull(); // 进程仍存活，排除整进程 closeAll 掩盖
      expect(pcb.fdTable.size).toBe(fdBefore);
      expect((k.devices as unknown as { sockets: Map<number, unknown> }).sockets.size).toBe(sockBefore);
      expect((k.devices as unknown as { socketBuf: Map<string, unknown> }).socketBuf.size).toBe(bufBefore);
      expect(k.verify()).toEqual([]);
    }
  });
});
