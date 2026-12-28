/**
 * 虚拟设备和文件描述符账本。
 *
 * 设备模块不访问真实磁盘或网络，只提供可预测的虚拟 fd 和简单 I/O 结果。
 * 页缓存回收以后续内存模块注入为主，这里只保留设备状态和 fd 生命周期。
 */
import type { FdEntry, PCB } from './types';

export class VirtualDevices {
  // fd 从 3 开始，保留 0/1/2 给标准输入输出的模拟语义。
  private nextFd = 3;
  // 该表只记录打开状态，具体 FdEntry 仍归对应 PCB 所有。
  private readonly openFiles = new Map<number, number>();

  open(pcb: PCB, fileKey: string, nonBlocking = false, tick = 0): number {
    // 每次打开都会产生新的 fd，但同一文件的 targetId 由文本哈希稳定生成。
    const fd = this.nextFd++;
    const targetId = this.hashFileKey(fileKey);
    const entry: FdEntry = { fd, kind: 'FILE', targetId, refCount: 1, nonBlocking, openTick: tick };
    // FdEntry 写入进程自己的 fdTable，线程共享同一张进程表。
    pcb.fdTable.set(fd, entry);
    this.openFiles.set(fd, targetId);
    return fd;
  }

  close(pcb: PCB, fd: number): boolean {
    // 先从 PCB 删除，删除失败说明 fd 不属于当前进程。
    if (!pcb.fdTable.delete(fd)) return false;
    this.openFiles.delete(fd);
    return true;
  }

  read(pcb: PCB, fd: number, lengthBytes: number): number {
    // 读取只接受普通文件 fd，设备和无效 fd 返回统一错误码。
    const entry = pcb.fdTable.get(fd);
    if (!entry || entry.kind !== 'FILE') return -1;
    // 虚拟设备不访问真实磁盘，返回请求的非负字节数。
    return Math.max(0, Math.floor(lengthBytes));
  }

  getOpenCount(): number { return this.openFiles.size; }

  private hashFileKey(key: string): number {
    // FNV-1a 只使用整数运算，保证不同平台得到同一个 inode 模拟编号。
    let result = 2166136261;
    for (let index = 0; index < key.length; index += 1) {
      result ^= key.charCodeAt(index);
      result = Math.imul(result, 16777619) >>> 0;
    }
    return result >>> 0;
  }
}
