import { describe, expect, test } from 'vitest';
import { Kernel } from '../../../01_组长_架构与内核/src/core/kernel';
import { MAX_FD_PER_PROCESS } from '../../src/core/devices';

describe('内核套接字缓冲与 fd 上限资源治理', () => {
  test('单进程 fd 达到上限后拒绝新建 socket，不产生无 fd 孤儿缓冲，关闭后可恢复', () => {
    const kernel = new Kernel({ cpuCount: 1, totalFrames: 4096, backgroundDaemons: false });
    const pcb = kernel.createProcess('fd_leak_proc', 900, 4, { pureCarrier: true });
    const acceptedFds: number[] = [];

    // 模拟循环 SOCK ACCEPT 反复覆盖变量而不关闭旧 fd（句柄泄漏场景），尝试超出上限 50 次
    for (let i = 0; i < MAX_FD_PER_PROCESS + 50; i += 1) {
      const fd = kernel.devices.materializeAcceptedConnection(pcb, -1, true, kernel.tick, pcb.kseIds[0] ?? 0);
      if (fd >= 0) acceptedFds.push(fd);
    }

    expect(acceptedFds).toHaveLength(MAX_FD_PER_PROCESS);
    expect(pcb.fdTable.size).toBe(MAX_FD_PER_PROCESS);

    // 关键不变式：每个存活的 socketBuf 缓冲块都恰好对应一个仍打开的 SOCKET_CONN fd，无孤儿缓冲块
    const connCount = [...pcb.fdTable.values()].filter((e) => e.kind === 'SOCKET_CONN').length;
    expect(connCount).toBe(MAX_FD_PER_PROCESS);
    expect(kernel.devices.socketBuf.size).toBe(connCount);

    // 关闭一个连接 fd 后：fd 数与 socketBuf 同步减 1，腾出的配额允许再次成功建立连接
    const fdToClose = acceptedFds[0]!;
    expect(kernel.devices.close(pcb, fdToClose, kernel.tick)).toBe(true);
    expect(pcb.fdTable.size).toBe(MAX_FD_PER_PROCESS - 1);
    expect(kernel.devices.socketBuf.size).toBe(MAX_FD_PER_PROCESS - 1);

    const newFd = kernel.devices.materializeAcceptedConnection(pcb, -1, true, kernel.tick, pcb.kseIds[0] ?? 0);
    expect(newFd).toBeGreaterThanOrEqual(0);
    expect(pcb.fdTable.size).toBe(MAX_FD_PER_PROCESS);
    expect(kernel.getMetricsSnapshot().invalidFreeCount).toBe(0);
  });

  test('缺片 LRU 回收覆盖干净套接字缓冲块，后续 close(fd) 幂等安全不重复释放', () => {
    const kernel = new Kernel({
      cpuCount: 1, totalFrames: 512, backgroundDaemons: false,
      policySwitches: { enable_anchor_bind: true },
    });
    const pcb = kernel.createProcess('sock_owner', 901, 4, { pureCarrier: true });
    const fds: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      const fd = kernel.devices.materializeAcceptedConnection(pcb, -1, true, kernel.tick, pcb.kseIds[0] ?? 0);
      expect(fd).toBeGreaterThanOrEqual(0);
      fds.push(fd);
    }
    expect(kernel.devices.socketBuf.size).toBe(12);

    // 主动请求 LRU 回收 5 片：应成功从 socketBuf 中腾出 5 个物理页片，并先摘除对应索引
    const freeBefore = kernel.getMetricsSnapshot().freePoolFrames;
    const reclaimed = kernel.devices.reclaimCleanPageCache(5);
    expect(reclaimed).toBe(5);
    expect(kernel.devices.socketBuf.size).toBe(7);
    expect(kernel.getMetricsSnapshot().freePoolFrames).toBe(freeBefore + 5);

    // 对全部 12 个连接 fd 执行 close（其中 5 个缓冲块已被 LRU 提前回收）：必须全部幂等关闭成功且 invalidFreeCount 为 0
    for (const fd of fds) {
      expect(kernel.devices.close(pcb, fd, kernel.tick)).toBe(true);
    }
    expect(pcb.fdTable.size).toBe(0);
    expect(kernel.devices.socketBuf.size).toBe(0);
    expect(kernel.getMetricsSnapshot().invalidFreeCount).toBe(0);
  });

  test('关闭 enable_anchor_bind 时不触发套接字缓冲缺片 LRU 回收（A3 门控一致）', () => {
    const kernel = new Kernel({
      cpuCount: 1, totalFrames: 512, backgroundDaemons: false,
      policySwitches: { enable_anchor_bind: false },
    });
    const pcb = kernel.createProcess('sock_a3', 902, 4, { pureCarrier: true });
    for (let i = 0; i < 4; i += 1) {
      kernel.devices.materializeAcceptedConnection(pcb, -1, true, kernel.tick, pcb.kseIds[0] ?? 0);
    }
    const reclaimed = kernel.devices.reclaimCleanPageCache(3);
    expect(reclaimed).toBe(0);
    expect(kernel.devices.socketBuf.size).toBe(4);
  });

  test('S1 综合场景 seed=42 连续跑到 42000 tick 不再因套接字缓冲堆积陷入 OOM 死局', () => {
    const kernel = new Kernel({
      rootSeed: 42, cpuCount: 8, schedulerAlgorithm: 'RR', kConfig: 3,
      policyGroup: 'G4_OURS', scenarioId: 'S1', backgroundDaemons: true,
    });
    kernel.step(42000);
    const m = kernel.getMetricsSnapshot();
    expect(m.durationTicks).toBe(42000);
    expect(m.oomRejectCount).toBe(0);
    expect(m.admissionRatePermille).toBe(1000);
    expect(m.invalidFreeCount).toBe(0);
    expect(m.busyFreeCount).toBe(0);
    expect(m.abnormalLockExitCount).toBe(0);
  }, 30000);
});
