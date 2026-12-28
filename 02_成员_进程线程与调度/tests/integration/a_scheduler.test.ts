import { describe, expect, it } from 'vitest';
import { Kernel } from '../../../01_组长_架构与内核/src/core/kernel';
import { SyncIpc } from '../../src/core/sync_ipc';
import type { KSE, MicroInstr, UCB } from '../../../01_组长_架构与内核/src/core/types';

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
});


