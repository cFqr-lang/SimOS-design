/**
 * 虚拟设备、页缓存与 DMA 钉页管理（设计 §3.6，L421-425）。
 *
 *  - 持有 48 个虚拟 inode、8192 块虚拟盘状态、pageCache、socketBuf 与磁盘 FIFO 队列；
 *  - 页缓存释放铁律：先从 pageCache 删除索引项，再调用 memory.kernelFreeInternal；
 *  - 钉页块仅在 IRQ1 时由 devices 调 memory.completeDmaIo 解钉，M 绝不代解。
 */
import type {
  FdEntry, MicroInstr, MonitorEvent, PCB,
} from '../../../01_组长_架构与内核/src/core/types';
import type { MemoryManager } from '../../../03_成员_内存管理与寿命策略/src/core/memory';

type SockInstr = Extract<MicroInstr, { op: 'SOCK' }>;

export interface VirtualInodeRecord {
  inodeId: number;
  pathLabel: string;
  sizeBytes: number;
  inodeOpenCount: number;
}

export interface PageCacheEntry {
  blockId: number;
  lastAccessTick: number;
  dirty: boolean;
  pinCount?: number;
  ready?: boolean;
  inodeId?: number;
  pageIdx?: number;
}

export interface DiskIoRequest {
  pid: number;
  kseId: number;
  utid: number | null;
  execTag: string;
  inodeId: number;
  pageIdx: number;
  sizeBytes: number;
  submitTick: number;
  finishTick: number;
  pinnedBufBlockId: number;
  pinPfn: number;
  pageCacheBlockId: number;
  pageCacheKey: string;
  saveResultAs?: string;
}

export interface NetIoEvent {
  finishTick: number;
  execTag: string;
  pid: number;
  kind: 'ACCEPT' | 'RECV';
  bytes: number;
  listenTarget: number;
  nonBlock: boolean;
  kseId: number;
  saveResultAs?: string;
  saveFdAs?: string;
}

export interface DevicesTickResult {
  diskDone: Array<{ req: DiskIoRequest; result: number }>;
  netDone: NetIoEvent[];
}

// 虚拟盘固定提供 48 个虚拟 inode（方案 §3.6），所有文件键经哈希映射到 1..48 号 inode。
const INODE_COUNT = 48;
// 单进程最大同时打开句柄数（对齐 Linux 默认 RLIMIT_NOFILE=1024 软上限）：防止句柄泄漏或循环 accept 无限占用内核 socket 缓冲。
export const MAX_FD_PER_PROCESS = 1024;

function hashText(text: string): number {
  // FNV-1a 32 位字符串哈希：偏移基数 2166136261 与质数乘子 16777619 为标准魔数，保证 fileKey 到 inodeId 的映射确定、无随机性且跨运行一致。
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

export class VirtualDevices {
  readonly inodes = new Map<number, VirtualInodeRecord>();
  /** 全局 inode 打开计数（全系统所有进程 fdTable 中文件 fd 总数）。 */
  // 全局文件打开计数等于全系统所有进程 fdTable 中 FILE 类型 fd 总数，配合单 inode 的 inodeOpenCount 判定页缓存锚点关闭时机。
  inodeOpenCount = 0;
  /** 8192 块虚拟盘状态（按逻辑块号记录最新写入标记）。 */
  // 8192 个逻辑盘块的状态数组：以非零标记写回/读取痕迹，轻量模拟持久盘块而不操作真实文件系统。
  readonly diskBlocks: Uint8Array = new Uint8Array(8192);

  readonly pageCache = new Map<string, PageCacheEntry>();
  readonly socketBuf = new Map<string, { blockId: number; lastAccessTick: number; dirty: boolean }>();
  readonly diskQueue: DiskIoRequest[] = [];
  readonly netEvents: NetIoEvent[] = [];

  private readonly sockets = new Map<number, { connId: number; isListen: boolean; pid: number }>();
  private readonly acceptBacklog = new Map<number, number[]>();
  // fd 从 3 开始递增分配（惯例上 0/1/2 预留给标准输入、输出、错误），同时兼容跳过 fdTable 中已被占用的编号。
  private nextFd = 3;
  private nextConnId = 1;
  // 记录最近一次 stepDevices 的时钟 tick：供由内存子系统回调、本身不带 tick 参数的 LRU 回收接口获取当前时间戳。
  private currentTick = 0;
  private memory: MemoryManager | null = null;
  private eventSink: (ev: MonitorEvent) => void = () => undefined;
  // 页缓存 LRU 回收策略门控：由 Kernel 绑定到 enable_anchor_bind 策略开关，关闭锚点绑定策略时禁止内存子系统淘汰页缓存。
  private lruReclaimGate: () => boolean = () => true;

  constructor() {
    // 预建 1..48 号 inode 记录（避开 0 号），每个虚拟文件默认大小 1MB（1<<20 字节）。
    for (let i = 1; i <= INODE_COUNT; i += 1) {
      this.inodes.set(i, {
        inodeId: i,
        pathLabel: `/data/vdisk_${i}.dat`,
        sizeBytes: 1 << 20,
        inodeOpenCount: 0,
      });
    }
  }

  bindMemory(memory: MemoryManager): void {
    this.memory = memory;
  }

  setEventSink(sink: (ev: MonitorEvent) => void): void {
    this.eventSink = sink;
  }

  setLruReclaimGate(gate: () => boolean): void {
    this.lruReclaimGate = gate;
  }

  inodeForFileKey(fileKey: string): number {
    // 哈希值对 48 取模再加 1，将任意文件路径键稳定映射到合法的 1..48 号 inode。
    return (hashText(fileKey) % INODE_COUNT) + 1;
  }

  /** sys_open：建立本进程 FdEntry 并递增 inode 打开计数，发送 FD_CHANGE。 */
  open(pcb: PCB, fileKey: string, nonBlocking: boolean, tick: number): number {
    // 单进程 fd 软上限（对齐真实 OS RLIMIT_NOFILE）：句柄泄漏到顶返回失败码，拒绝继续无界占用内核资源。
    if (!this.canAllocateFd(pcb)) return -11;
    // sys_open：定位 inode 并分配本进程新 fd，创建 FILE 类型 FdEntry（refCount=1），同步递增该 inode 与全局打开计数并发出一次 FD_CHANGE。
    const inodeId = this.inodeForFileKey(fileKey);
    const inode = this.inodes.get(inodeId) ?? this.inodes.get(1)!;
    const fd = this.allocateFd(pcb);
    const entry: FdEntry = {
      fd,
      kind: 'FILE',
      targetId: inode.inodeId,
      refCount: 1,
      nonBlocking,
      openTick: tick,
    };
    pcb.fdTable.set(fd, entry);
    inode.inodeOpenCount += 1;
    this.inodeOpenCount += 1;
    this.emitFdChange(pcb, tick);
    return fd;
  }

  getFd(pcb: PCB, fd: number): FdEntry | undefined {
    return pcb.fdTable.get(fd);
  }

  /**
   * sys_close：释放本进程 fd；当该 inode 引用计数归零（或全局 inodeOpenCount 归零）时执行 closeAnchor。
   */
  close(pcb: PCB, fd: number, tick: number): boolean {
    // sys_close：fd 不在本进程 fdTable 中则返回 false；存在则先从表中摘除，后续引用计数判断基于摘除后的真实剩余句柄。
    const entry = pcb.fdTable.get(fd);
    if (!entry) return false;
    pcb.fdTable.delete(fd);
    if (entry.kind === 'FILE') {
      // 文件 fd 关闭时递减 inode 计数与全局计数（钳制 >=0 防下溢）；当该 inode 打开计数归零或全局文件句柄归零时回收 INODE_CACHE 锚点缓存页。
      const inode = this.inodes.get(entry.targetId);
      if (inode) inode.inodeOpenCount = Math.max(0, inode.inodeOpenCount - 1);
      this.inodeOpenCount = Math.max(0, this.inodeOpenCount - 1);
      if ((inode && inode.inodeOpenCount === 0) || this.inodeOpenCount === 0) {
        this.closeAnchor('INODE_CACHE', entry.targetId, tick);
      }
    // socket 类型 fd 转交 releaseSocketConnection 回收连接缓冲与元数据；末尾统一发一次 FD_CHANGE 刷新监控视图。
    } else if (entry.kind === 'SOCKET_CONN' || entry.kind === 'SOCKET_LISTEN') {
      this.releaseSocketConnection(pcb, entry.targetId, tick);
    }
    this.emitFdChange(pcb, tick);
    return true;
  }

  /** 进程退出关闭所有 fd（FD_CHANGE 汇总发送一次，避免重复噪音）。 */
  // 进程退出批量关闭全部 fd：回收逻辑与单个 close 完全一致，但全部关完只发一次汇总 FD_CHANGE，避免大量句柄关闭引发事件刷屏。
  closeAllForProcess(pcb: PCB, tick: number): void {
    const fds = [...pcb.fdTable.keys()];
    if (fds.length === 0) return;
    for (const fd of fds) {
      const entry = pcb.fdTable.get(fd);
      if (!entry) continue;
      pcb.fdTable.delete(fd);
      // 与单个 close 相同的递减与归零回收规则，确保进程退出后不会残留指向已死进程句柄的 inode 计数或悬空页缓存锚点。
      if (entry.kind === 'FILE') {
        const inode = this.inodes.get(entry.targetId);
        if (inode) inode.inodeOpenCount = Math.max(0, inode.inodeOpenCount - 1);
        this.inodeOpenCount = Math.max(0, this.inodeOpenCount - 1);
        if ((inode && inode.inodeOpenCount === 0) || this.inodeOpenCount === 0) {
          this.closeAnchor('INODE_CACHE', entry.targetId, tick);
        }
      } else if (entry.kind === 'SOCKET_CONN' || entry.kind === 'SOCKET_LISTEN') {
        this.releaseSocketConnection(pcb, entry.targetId, tick);
      }
    }
    this.emitFdChange(pcb, tick);
  }

  /** 锚点关闭回收：INODE_CACHE 先回写脏页，再删索引、后释放内核块。 */
  closeAnchor(kind: 'INODE_CACHE' | 'SOCKET_BUF', targetId: number, tick: number): number {
    let freed = 0;
    if (kind === 'INODE_CACHE') {
      const keys: string[] = [];
      // 回收 INODE_CACHE：找出属于该 inode 的全部页缓存键（inodeId 缺省回退解析键前缀），脏页先写回虚拟盘状态并清 dirty 标记，再统一释放。
      for (const [key, entry] of this.pageCache.entries()) {
        const inodeId = entry.inodeId ?? Number(key.split(':')[0]);
        if (inodeId === targetId) {
          keys.push(key);
          if (entry.dirty) {
            entry.dirty = false;
            // 盘块散列公式 (inodeId*131 + pageIdx) % 8192：质数步长 131 把不同 inode 的相同页号打散到不同盘块槽位，降低同槽覆盖概率。
            this.diskBlocks[(inodeId * 131 + (entry.pageIdx ?? 0)) % this.diskBlocks.length] = 1;
          }
        }
      }
      // 收集完匹配键后调用 freePageCacheKeys 执行“先删索引、后放内核块”的安全释放顺序。
      freed += this.freePageCacheKeys(keys, 'ANCHOR_CLOSE', tick);
    } else {
      // 回收 SOCKET_BUF：匹配 `${connId}` 或 `${connId}:` 前缀的键，同样先删 socketBuf 索引再调 kernelFreeInternal 释放内核缓冲块。
      const prefix = `${targetId}`;
      for (const [key, entry] of [...this.socketBuf.entries()]) {
        if (key === prefix || key.startsWith(`${prefix}:`)) {
          this.socketBuf.delete(key);
          if (this.memory && entry.blockId > 0) {
            this.memory.kernelFreeInternal(entry.blockId, tick, 'ANCHOR_CLOSE');
            freed += 1;
          }
        }
      }
    }
    return freed;
  }

  /**
   * M 通过回调调用的内核自有缓冲缺片按需 LRU 回收：统一回收干净的文件页缓存块（INODE_CACHE）与
   * 干净的套接字缓冲块（SOCKET_BUF），只挑未钉住、非填充中的缓存块，按同一 LRU 顺序逐个先删索引再释放内核块。
   * 注意：套接字缓冲为内核自有占位缓冲块（不与用户地址空间共享，逻辑 UAF 为 0）；回收仅删除 socketBuf 索引并释放物理缓冲块，
   * 保留连接 fd 与 sockets 元数据——后续 close(fd) 时 releaseSocketConnection 查不到 socketBuf 索引会幂等跳过释放，绝不二次释放。
   */
  reclaimCleanPageCache(targetFrames: number): number {
    const tick = this.currentTick;
    // 双重闸门：目标回收片数不为正或策略门控未放行（锚点绑定未开启）时直接返回 0，不动任何缓存页。
    if (targetFrames <= 0 || !this.lruReclaimGate() || !this.memory) return 0;
    const candidates: Array<{ store: 'page' | 'sock'; key: string; lastAccessTick: number; blockId: number; frames: number }> = [];
    for (const [key, entry] of this.pageCache.entries()) {
      // 候选安全过滤：脏页（未写回）、仍在填充中（ready===false）或逻辑钉住（pinCount>0）的缓存页一律不可淘汰。
      if (entry.dirty || entry.ready === false || (entry.pinCount ?? 0) > 0) continue;
      const block = this.memory.getBlock(entry.blockId);
      // 陈旧索引清理：底层块已不存在或已释放时顺手从索引删除，但不计入腾出片数、也不重复调释放函数。
      if (!block || block.freed) {
        this.pageCache.delete(key);
        continue;
      }
      // 物理 DMA 钉住检查：dmaPinCount>0 说明磁盘控制器正在读写该物理帧，即使逻辑未钉也绝不淘汰。
      if (block.dmaPinCount > 0) continue;
      candidates.push({ store: 'page', key, lastAccessTick: entry.lastAccessTick, blockId: entry.blockId, frames: Math.max(1, block.pfns.length) });
    }
    // 套接字缓冲候选：同样只收干净且未被 DMA 钉住的块（方案 §5.4 与红线 5②允许内核缺片回收 Socket 缓冲）。
    for (const [key, entry] of this.socketBuf.entries()) {
      if (entry.dirty) continue;
      const block = this.memory.getBlock(entry.blockId);
      if (!block || block.freed) {
        this.socketBuf.delete(key);
        continue;
      }
      if (block.dmaPinCount > 0) continue;
      candidates.push({ store: 'sock', key, lastAccessTick: entry.lastAccessTick, blockId: entry.blockId, frames: Math.max(1, block.pfns.length) });
    }
    // LRU 排序：按 lastAccessTick 升序（最久未用优先），平局按 blockId 升序保证淘汰顺序完全确定（跨机一致）。
    candidates.sort((left, right) =>
      left.lastAccessTick - right.lastAccessTick || left.blockId - right.blockId);

    let freedFrames = 0;
    // 按 LRU 顺序逐个回收直至累计腾出片数达标：严格先删除缓存索引再 memory.kernelFreeInternal（先摘引用再放帧，防释放回调重入查到死索引）。
    for (const candidate of candidates) {
      if (freedFrames >= targetFrames) break;
      if (candidate.store === 'page') this.pageCache.delete(candidate.key);
      else this.socketBuf.delete(candidate.key);
      this.memory.kernelFreeInternal(candidate.blockId, tick, 'CACHE_LRU');
      freedFrames += candidate.frames;
    }
    return freedFrames;
  }

  /** kflushd 周期写回脏页（置 dirty=false 并更新虚拟盘状态）。 */
  flushDirtyPages(tick: number): number {
    // kflushd 周期写回：遍历全部页缓存，将 dirty=true 的页写回虚拟盘状态位、清 dirty 并更新 lastAccessTick，返回本次写回页数。
    let flushed = 0;
    for (const [key, entry] of this.pageCache.entries()) {
      if (!entry.dirty) continue;
      const inodeId = entry.inodeId ?? Number(key.split(':')[0]);
      this.diskBlocks[(inodeId * 131 + (entry.pageIdx ?? 0)) % this.diskBlocks.length] = 1;
      entry.dirty = false;
      entry.lastAccessTick = tick;
      flushed += 1;
    }
    return flushed;
  }

  // 按 `${inodeId}:${pageIdx}` 定位缓存项并设置 dirty 标志；缓存项不存在时返回 false 不新建条目。
  markPageDirty(inodeId: number, pageIdx: number, dirty = true): boolean {
    const entry = this.pageCache.get(`${inodeId}:${pageIdx}`);
    if (!entry) return false;
    entry.dirty = dirty;
    return true;
  }

  lookupPageCache(inodeId: number, pageIdx: number, tick: number): PageCacheEntry | undefined {
    // 查询页缓存：命中即把 lastAccessTick 刷新为当前 tick（LRU“最近使用”语义），返回缓存条目供调用方判断 ready 与 blockId。
    const entry = this.pageCache.get(`${inodeId}:${pageIdx}`);
    if (entry) entry.lastAccessTick = tick;
    return entry;
  }

  ensurePageCacheEntry(inodeId: number, pageIdx: number, blockId: number, tick: number): PageCacheEntry {
    // 确保页缓存条目存在：不存在则创建 ready=false、pinCount=0 的新项（标记为填充中）；已存在则更新其关联 blockId 与访问时间。
    const key = `${inodeId}:${pageIdx}`;
    let entry = this.pageCache.get(key);
    if (!entry) {
      entry = { blockId, lastAccessTick: tick, dirty: false, pinCount: 0, ready: false, inodeId, pageIdx };
      this.pageCache.set(key, entry);
    } else {
      entry.blockId = blockId;
      entry.lastAccessTick = tick;
    }
    return entry;
  }

  submitDiskRead(req: DiskIoRequest): void {
    // 磁盘请求进入 FIFO 队列等待 stepDevices 按 finishTick 到期处理；提交本身不做同步 I/O 也不唤醒执行流。
    this.diskQueue.push(req);
  }

  /**
   * SOCK 指令非阻塞/立即路径处理；返回需要同步写回的结果或请求阻塞等待网络（由 syscall 层登记执行标签）。
   */
  socket(pcb: PCB, call: SockInstr, tick: number): {
    immediate: boolean;
    result: number;
    fd?: number;
    netWait?: { kind: 'ACCEPT' | 'RECV'; delayTicks: number; bytes: number; listenTarget: number };
  } {
    if (call.action === 'LISTEN') {
      // SOCK LISTEN 立即完成：创建监听 socket 与 fd 并返回，无需网络等待（fd 超限时返回负码且不附带 fd 字段）。
      const fd = this.socketListen(pcb, call.nonBlock ?? false, tick);
      if (fd < 0) return { immediate: true, result: fd };
      return { immediate: true, result: fd, fd };
    }
    if (call.action === 'CLOSE') {
      // SOCK CLOSE 解析目标 socket fd 并复用 close 释放资源：无效 fd 返回 -1，关闭成功返回 0。
      const fd = this.resolveSocketFd(pcb, call.action);
      if (fd < 0) return { immediate: true, result: -1 };
      const ok = this.close(pcb, fd, tick);
      return { immediate: true, result: ok ? 0 : -1 };
    }
    if (call.action === 'ACCEPT') {
      // ACCEPT 优先消费本进程 acceptBacklog：队首有连接就立即创建连接 socket（失败返回 -11），backlog 取空后顺手删除空键。
      const listenTarget = this.resolveListenTarget(pcb) ?? -1;
      const backlog = this.acceptBacklog.get(pcb.pid) ?? [];
      const readyConn = backlog.shift();
      if (backlog.length === 0) this.acceptBacklog.delete(pcb.pid);
      if (readyConn !== undefined) {
        const newFd = this.createAcceptedConnection(pcb, readyConn, call.nonBlock ?? false, tick);
        if (newFd < 0) return { immediate: true, result: -11 };
        return { immediate: true, result: newFd, fd: newFd };
      }
      // backlog 为空时：非阻塞 ACCEPT 立即返回 -11（EAGAIN）；阻塞 ACCEPT 返回 immediate=false 并附带 45 tick 延迟的 ACCEPT 网络等待参数。
      if (call.nonBlock) return { immediate: true, result: -11 };
      return {
        immediate: false,
        result: 0,
        netWait: { kind: 'ACCEPT', delayTicks: 45, bytes: 0, listenTarget },
      };
    }
    // SEND / RECV
    // SEND/RECV 先解析 socket fd：若拿到的是非 socket 类型 fd（如普通文件）则拒绝并返回 -1，不进入网络模拟。
    const fd = this.resolveSocketFd(pcb, call.action);
    const fdEntry = fd >= 0 ? pcb.fdTable.get(fd) : undefined;
    if (fdEntry && fdEntry.kind !== 'SOCKET_CONN' && call.action !== 'SEND') {
      // 无连接 fd 时仍允许阻塞 RECV 进入 NET_POLL 模拟等待对端；非 socket 文件 fd 则返回错误
      if (fdEntry) return { immediate: true, result: -1 };
    }
    if (call.action === 'SEND') {
      if (fdEntry && fdEntry.kind !== 'SOCKET_CONN') return { immediate: true, result: -1 };
      // SEND 模拟立即发送成功：有效连接 fd 返回 256 字节；无连接 fd 时阻塞式 SEND 仍按 256 字节模拟，非阻塞无 fd 返回 -11。
      return { immediate: true, result: fd >= 0 ? 256 : (call.nonBlock ? -11 : 256) };
    }
    // 非阻塞 RECV 未就绪立即返回 -11；阻塞 RECV 计算确定性延迟后走 netWait 等待网络事件。
    if (call.nonBlock) return { immediate: true, result: -11 };
    const connId = fdEntry?.targetId ?? -1;
    // RECV 延迟公式：spread=(tick+connId)%5（connId 无效时用固定相位 7）得到 0..4，延迟为 40+spread*15（40~100 tick 五档），完全确定无随机源。
    const spread = (tick + (connId > 0 ? connId : 7)) % 5;
    const delay = 40 + spread * 15;
    return {
      immediate: false,
      result: 0,
      netWait: { kind: 'RECV', delayTicks: delay, bytes: 512, listenTarget: connId },
    };
  }

  submitNetEvent(event: NetIoEvent): void {
    this.netEvents.push(event);
  }

  /** 测试或驱动向指定 pid 注入一个立即可 ACCEPT 的后备连接（返回正整数标记）。 */
  enqueueIncomingConnection(pid: number): void {
    // 测试/驱动注入口：向指定 pid 的 acceptBacklog 压入一个可立即被 ACCEPT 取走的连接标记。
    const list = this.acceptBacklog.get(pid) ?? [];
    list.push(1);
    this.acceptBacklog.set(pid, list);
  }

  /** 阶段 2 推进外设队列：磁盘到期 IRQ1 解钉并标记页就绪；网络到期 IRQ2 由 Kernel 完成唤醒。 */
  stepDevices(tick: number): DevicesTickResult {
    // 记录当前设备时钟并初始化本 tick 完成结果容器（diskDone 供 IRQ1、netDone 供 IRQ2 分别处理）。
    this.currentTick = tick;
    const result: DevicesTickResult = { diskDone: [], netDone: [] };

    // 周期给处于 LISTEN 状态的 socket 补充确定性入站连接队列（上限防积压）
    // 模拟外部入站连接：每 60 tick 给处于 LISTEN 的 socket 补一个后备连接，单进程 backlog 上限 4 个防止无限积压撑爆内存。
    if (tick > 0 && tick % 60 === 0) {
      for (const meta of this.sockets.values()) {
        if (!meta.isListen) continue;
        const list = this.acceptBacklog.get(meta.pid) ?? [];
        if (list.length < 4) {
          list.push(meta.connId);
          this.acceptBacklog.set(meta.pid, list);
        }
      }
    }

    const remainingDisk: DiskIoRequest[] = [];
    for (const req of this.diskQueue) {
      // 扫描磁盘 FIFO 队列：未到 finishTick 的请求留在 remainingDisk 下轮继续等，已到期的进入 IRQ1 完成处理。
      if (req.finishTick > tick) {
        remainingDisk.push(req);
        continue;
      }
      // IRQ1 到达：先解钉用户 DMA 缓冲（若有），再标记页缓存可用
      // IRQ1 铁律顺序（方案 §3.6）：先调 memory.completeDmaIo 解钉用户 DMA 缓冲（只有设备 IRQ1 能解钉，M 绝不代解），再把对应页缓存项置 ready=true。
      if (this.memory && req.pinnedBufBlockId > 0) {
        this.memory.completeDmaIo(req.pinnedBufBlockId, req.pinPfn, tick);
      }
      const entry = this.pageCache.get(req.pageCacheKey);
      if (entry && entry.blockId === req.pageCacheBlockId) {
        entry.ready = true;
        entry.lastAccessTick = tick;
      }
      // 在对应虚拟盘块记录一次访问计数（对 251 取模循环，防止字节值溢出）；把 sizeBytes 作为成功读取字节数放进 diskDone 供唤醒交付。
      const diskIdx = Math.abs(req.inodeId * 131 + req.pageIdx) % this.diskBlocks.length;
      this.diskBlocks[diskIdx] = ((this.diskBlocks[diskIdx] ?? 0) + 1) % 251;
      result.diskDone.push({ req, result: req.sizeBytes });
    }
    // 原地清空队列再压回未完成请求：保留原数组引用不变且只留存未到期项（下方 netEvents 采用同样模式）。
    this.diskQueue.length = 0;
    this.diskQueue.push(...remainingDisk);

    const remainingNet: NetIoEvent[] = [];
    for (const event of this.netEvents) {
      // 网络事件按 finishTick<=tick 筛出到期的放入 netDone：设备层只分拣，具体 ACCEPT 建连接与唤醒由 Kernel 在 IRQ2 流程执行。
      if (event.finishTick <= tick) result.netDone.push(event);
      else remainingNet.push(event);
    }
    this.netEvents.length = 0;
    this.netEvents.push(...remainingNet);
    return result;
  }

  /** 在 IRQ2 交付 ACCEPT 时为新连接建 socket 内核缓冲块与 fd；失败返回 -11。 */
  materializeAcceptedConnection(pcb: PCB, listenTarget: number, nonBlock: boolean, tick: number, kseId: number): number {
    // IRQ2 物化 ACCEPT 连接：若事件携带的 listenTarget 无效（<0）则回退查找本进程当前 LISTEN socket，再创建连接 fd 与内核缓冲。
    const effectiveTarget = listenTarget >= 0 ? listenTarget : (this.resolveListenTarget(pcb) ?? -1);
    return this.createAcceptedConnection(pcb, effectiveTarget, nonBlock, tick, kseId);
  }

  private readonly readSeqByPid = new Map<number, number>();

  /** 确定性读请求序号（用于页号轮转与 pinUserBufPermille 取模）。 */
  nextReadSeq(pid: number): number {
    // 按进程独立的读序号计数器：先取旧值返回、再存 seq+1，保证各进程页号轮转与钉页判定互不干扰且完全确定。
    const seq = this.readSeqByPid.get(pid) ?? 0;
    this.readSeqByPid.set(pid, seq + 1);
    return seq;
  }

  private createAcceptedConnection(
    pcb: PCB, _listenTarget: number, nonBlock: boolean, tick: number, kseId = 0,
  ): number {
    // 创建已接受连接前必须能分配内核 socketBuf 缓冲且本进程 fd 未达上限：
    // 必须在 sysAlloc 分配缓冲之前检查 fd 上限，杜绝“缓冲已分配但无 fd 可挂”的孤儿内核缓冲泄漏。
    if (!this.memory || !this.canAllocateFd(pcb)) return -11;
    const connId = this.nextConnId++;
    // 通过 sysAlloc 分配 4096 字节、内核持有、带 SOCKET_BUF 锚点（targetId=connId）的 KERNEL_BUFFER 块，使连接缓冲纳入锚点生命周期管理。
    const outcome = this.memory.sysAlloc({
      pid: pcb.pid,
      kseId,
      creatorUtid: null,
      sizeBytes: 4096,
      isShared: false,
      isKernelOwned: true,
      isKernelStack: false,
      channel: 'KERNEL_BUFFER',
      allocSiteId: 'kernel_socket@sock_buf',
      anchor: { kind: 'SOCKET_BUF', targetId: connId },
      tick,
    });
    // 缓冲块分配失败返回 -11（connId 虽已自增但仅跳过未使用编号，无资源泄漏）；成功则登记 socketBuf、sockets 元数据并分配连接 fd。
    if (!outcome.ok) return -11;
    this.socketBuf.set(String(connId), { blockId: outcome.blockId, lastAccessTick: tick, dirty: false });
    this.sockets.set(connId, { connId, isListen: false, pid: pcb.pid });
    const fd = this.allocateFd(pcb);
    pcb.fdTable.set(fd, { fd, kind: 'SOCKET_CONN', targetId: connId, refCount: 1, nonBlocking: nonBlock, openTick: tick });
    this.emitFdChange(pcb, tick);
    return fd;
  }

  private socketListen(pcb: PCB, nonBlock: boolean, tick: number): number {
    if (!this.canAllocateFd(pcb)) return -11;
    // 监听 socket 分配唯一 connId 并标记 isListen=true；监听端不预建 socketBuf 数据缓冲块（连接缓冲在 ACCEPT 时才按连接建），最后建 fd 并发 FD_CHANGE。
    const connId = this.nextConnId++;
    this.sockets.set(connId, { connId, isListen: true, pid: pcb.pid });
    const fd = this.allocateFd(pcb);
    pcb.fdTable.set(fd, { fd, kind: 'SOCKET_LISTEN', targetId: connId, refCount: 1, nonBlocking: nonBlock, openTick: tick });
    this.emitFdChange(pcb, tick);
    return fd;
  }

  private releaseSocketConnection(pcb: PCB, targetId: number, tick: number): void {
    // 释放前引用检查：若本进程 fdTable 还有其他 fd 指向同一 targetId，则底层 socket 仍被引用，不执行回收。
    let stillReferenced = false;
    for (const entry of pcb.fdTable.values()) {
      if (entry.targetId === targetId) {
        stillReferenced = true;
        break;
      }
    }
    if (stillReferenced) return;
    const meta = this.sockets.get(targetId);
    // 监听 socket 只删元数据表项；普通连接 socket 遵循铁律：先删 socketBuf 索引、再 kernelFreeInternal 释放内核缓冲块、最后删 sockets 元数据。
    if (meta?.isListen) {
      this.sockets.delete(targetId);
      return;
    }
    // 连接关闭：先删 socketBuf 索引，再释放内核缓冲块
    const entry = this.socketBuf.get(String(targetId));
    this.socketBuf.delete(String(targetId));
    if (entry && this.memory && entry.blockId > 0) {
      this.memory.kernelFreeInternal(entry.blockId, tick, 'ANCHOR_CLOSE');
    }
    this.sockets.delete(targetId);
  }

  private resolveListenTarget(pcb: PCB): number | null {
    // 在本进程 fdTable 中查找第一个 SOCKET_LISTEN 条目的 targetId（connId），不存在则返回 null。
    for (const entry of pcb.fdTable.values()) {
      if (entry.kind === 'SOCKET_LISTEN') return entry.targetId;
    }
    return null;
  }

  private resolveSocketFd(pcb: PCB, action: string): number {
    // 优先查找连接 socket fd（排除 LISTEN fd）
    // 解析 socket fd 次序：优先找 SOCKET_CONN；若非 CLOSE 操作找不到连接 fd，允许回退使用 SOCKET_LISTEN fd，避免 CLOSE 误关监听端。
    for (const entry of pcb.fdTable.values()) {
      if (entry.kind === 'SOCKET_CONN') return entry.fd;
    }
    if (action !== 'CLOSE') {
      for (const entry of pcb.fdTable.values()) {
        if (entry.kind === 'SOCKET_LISTEN') return entry.fd;
      }
    }
    return -1;
  }

  private freePageCacheKeys(keys: string[], reason: 'CACHE_LRU' | 'ANCHOR_CLOSE', tick: number): number {
    let freed = 0;
    for (const key of keys) {
      const entry = this.pageCache.get(key);
      // 键已不存在则跳过防重复释放；存在则严格执行“先 pageCache.delete(key) 解除索引，再 kernelFreeInternal 释放块”的铁律并累加释放数。
      if (!entry) continue;
      // 先删索引项再释放底层块（铁律）
      this.pageCache.delete(key);
      if (this.memory && entry.blockId > 0) {
        this.memory.kernelFreeInternal(entry.blockId, tick, reason);
        freed += 1;
      }
    }
    return freed;
  }

  private canAllocateFd(pcb: PCB): boolean {
    return pcb.fdTable.size < MAX_FD_PER_PROCESS;
  }

  private allocateFd(pcb: PCB): number {
    if (!this.canAllocateFd(pcb)) return -1;
    // 全局 nextFd 单调递增并跳过本进程已占用的 fd 编号，保证进程内 fd 唯一且新建句柄尽量不复用刚关闭的低位编号。
    while (pcb.fdTable.has(this.nextFd)) this.nextFd += 1;
    const fd = this.nextFd;
    this.nextFd += 1;
    return fd;
  }

  private emitFdChange(pcb: PCB, tick: number): void {
    // 统计本进程监听 fd、活跃连接 fd 与普通文件 fd 三类数量，封装为 FD_CHANGE 事件发给事件总线，驱动监控与 UI 实时更新。
    let listenFdCount = 0;
    let activeSocketFdCount = 0;
    let regularFileFdCount = 0;
    for (const entry of pcb.fdTable.values()) {
      if (entry.kind === 'SOCKET_LISTEN') listenFdCount += 1;
      else if (entry.kind === 'SOCKET_CONN') activeSocketFdCount += 1;
      else if (entry.kind === 'FILE') regularFileFdCount += 1;
    }
    this.eventSink({
      type: 'FD_CHANGE',
      pid: pcb.pid,
      listenFdCount,
      activeSocketFdCount,
      regularFileFdCount,
      tick,
    });
  }
}
