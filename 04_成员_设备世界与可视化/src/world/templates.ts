/** 全形态负载微指令模板：只描述行为，绝不写寿命标签（设计 §3.2.2、§7.2）。 */
import { buildAllocSiteId, type MicroInstr, type WorkloadKind } from '../../../01_组长_架构与内核/src/core/types';
import { loadFunction } from './interpreter';

// 7 种负载枚举到规范模板函数名的映射；模板字典也会按枚举原名与 wl_* 名双注册。
const WORKLOAD_TEMPLATE_NAMES: Record<WorkloadKind, string> = {
  IO_HEAVY: 'wl_io_heavy',
  NET_SESSION: 'wl_net_session',
  CPU_HEAVY: 'wl_cpu_heavy',
  INTERACTIVE: 'wl_interactive',
  BATCH: 'wl_batch',
  DAEMON: 'wl_daemon',
  REALTIME: 'wl_realtime',
};

function buildTemplates(): Record<string, MicroInstr[]> {
  // 全部模板集中定义为纯数据微指令数组：只含行为与尺寸参数，绝不携带寿命标签，保证各策略组负载完全同源。
  const dict: Record<string, MicroInstr[]> = {
    // 长驻空载宿主：只做定时睡眠，不产生业务 MALLOC，全程不退出。
    host_idle_loop: [
      // 循环 3000 次每次睡 50 tick（合计 150000 tick，远超常规 20000 tick 场景时长，因此实际常驻不退出）。
      { op: 'LOOP', times: 3000, body: [{ op: 'SLEEP', ticks: 50 }] },
      // 理论上的兜底退出指令（在场景时长内不会执行到）。
      { op: 'EXIT' },
    ],

    // S2 固定站点脚本：原始树仅 1 个 MALLOC 主节点，循环 3 槽按 -3 规则抽 2~3 块。
    slow_session_work: [
      // 展开成 3 条同站点 MALLOC（共享同一 siteTag）：尺寸编码 -3 配合句柄组 s_bufs[] 保证每组分配 2 或 3 块，尺寸从三档随机抽。
      { op: 'LOOP', times: 3, body: [{ op: 'MALLOC', size: -3, saveAs: 's_bufs[]' }] },
      // SLEEP -1：从局部变量表读取建流时由内核预填的计划持有节拍数睡眠（S2 慢站点对应 2200~3800 tick）。
      { op: 'SLEEP', ticks: -1 },
      // 醒来后一次性释放句柄组内全部块，然后正常退出。
      { op: 'FREE', varName: 's_bufs[]' },
      { op: 'EXIT' },
    ],
    // S2 快寿命对照脚本：与 slow_session_work 结构完全对称（同尺寸抽取规则、同循环槽数），唯一区别是站点号与对应持有区间。
    fast_parse_loop: [
      // 句柄组 f_bufs[] 按 -3 规则分配 2~3 块三档尺寸，3 次循环共享同一静态分配站点。
      { op: 'LOOP', times: 3, body: [{ op: 'MALLOC', size: -3, saveAs: 'f_bufs[]' }] },
      // 读取预填的计划持有节拍数睡眠（S2 快站点对应 60~140 tick）。
      { op: 'SLEEP', ticks: -1 },
      // 释放整组句柄并退出。
      { op: 'FREE', varName: 'f_bufs[]' },
      { op: 'EXIT' },
    ],

    // S4 快/慢通道与世界层 S6 业务站点函数（代表 KSE 由计划桥驱动，脚本本身亦含唯一 MALLOC 主节点）。
    ctx_fast: [
      // 申请 512B 到固定变量：全函数仅此 1 个 MALLOC 节点，提供唯一静态站点号供 S4 快通道批次挂接。
      { op: 'MALLOC', size: 512, saveAs: 'ctx_fast_buf' },
      { op: 'FREE', varName: 'ctx_fast_buf' },
      { op: 'EXIT' },
    ],
    ctx_slow: [
      // S4 慢通道专用站点锚函数：独立函数名使 allocSiteId（ctx_slow@N0）与快通道完全区分开。
      { op: 'MALLOC', size: 512, saveAs: 'ctx_slow_buf' },
      { op: 'FREE', varName: 'ctx_slow_buf' },
      { op: 'EXIT' },
    ],
    biz_buf: [
      // S6 唯一业务站点锚函数：1024B 分配节点生成 SITE_S6_BIZ（biz_buf@N0），1000 批相位实验共用此站点。
      { op: 'MALLOC', size: 1024, saveAs: 'biz_b' },
      { op: 'FREE', varName: 'biz_b' },
      { op: 'EXIT' },
    ],

    // 磁盘重 I/O：每轮短 CPU 工作段后阻塞磁盘读，128B~1KB 小缓冲随单次 I/O 回合释放。
    wl_io_heavy: [
      // 打开 3 个独立磁盘文件句柄分别存入 fd_io_a/b/c，循环内复用以形成不同文件 I/O 流。
      { op: 'OPEN', fileKey: 'disk_io_a', saveFdAs: 'fd_io_a' },
      { op: 'OPEN', fileKey: 'disk_io_b', saveFdAs: 'fd_io_b' },
      { op: 'OPEN', fileKey: 'disk_io_c', saveFdAs: 'fd_io_c' },
      {
        // 700 轮 I/O 回合，每轮 3 次“申请小缓冲 -> 阻塞读盘 -> 立即释放”。
        op: 'LOOP', times: 700, body: [
          // 第 1 路：256B 缓冲支撑 512B 读盘，读完成（或阻塞唤醒）后即释放。
          { op: 'MALLOC', size: 256, saveAs: 'io_buf0' },
          { op: 'IO_READ', fdVar: 'fd_io_a', size: 512 },
          { op: 'FREE', varName: 'io_buf0' },
          // 第 2 路：512B 缓冲配 512B 读盘。
          { op: 'MALLOC', size: 512, saveAs: 'io_buf1' },
          { op: 'IO_READ', fdVar: 'fd_io_b', size: 512 },
          { op: 'FREE', varName: 'io_buf1' },
          // 第 3 路：1024B 缓冲配 512B 读盘，结束后进入下一轮循环。
          { op: 'MALLOC', size: 1024, saveAs: 'io_buf2' },
          { op: 'IO_READ', fdVar: 'fd_io_c', size: 512 },
          { op: 'FREE', varName: 'io_buf2' },
        ],
      },
      { op: 'EXIT' },
    ],

    // 网络会话：非监听普通连接，长等 RECV（阻塞 NET_POLL）配会话缓冲。
    wl_net_session: [
      // 非阻塞 ACCEPT 获取会话描述符保存到 fd_sess、返回码存入 ns_acc_rc，避免在脚本启动处长时间挂起。
      { op: 'SOCK', action: 'ACCEPT', nonBlock: true, saveFdAs: 'fd_sess', saveResultAs: 'ns_acc_rc' },
      {
        // 500 轮网络收包会话循环：缓冲在 RECV 阻塞等待网络期间一直存活（网络等时寿命）。
        op: 'LOOP', times: 500, body: [
          { op: 'MALLOC', size: 512, saveAs: 'ns_buf' },
          // 阻塞式 RECV（nonBlock=false）：无包时进入网络等待阻塞，会话缓冲随阻塞持有。
          { op: 'SOCK', action: 'RECV', nonBlock: false, saveResultAs: 'ns_rc' },
          { op: 'FREE', varName: 'ns_buf' },
          // 每轮收包处理后固定休眠 30 tick 模拟会话间歇。
          { op: 'SLEEP', ticks: 30 },
        ],
      },
      { op: 'EXIT' },
    ],

    // 计算密集：4KB~64KB 中大对象整轮持有，TOUCH costTicks 提供连续不阻塞 CPU 计算段。
    wl_cpu_heavy: [
      {
        // 160 轮大对象计算循环：跨多轮循环边界持有时长由 TOUCH 微步累加决定。
        op: 'LOOP', times: 160, body: [
          // 每轮开始集中申请两块中大尺寸矩阵缓冲（16KB 与 32KB）。
          { op: 'MALLOC', size: 16384, saveAs: 'cpu_mat_a' },
          { op: 'MALLOC', size: 32768, saveAs: 'cpu_mat_b' },
          // 对两块缓冲分别执行 80 与 60 个微步的非阻塞纯 CPU 触碰（共 140 tick 计算段，两块全程同时存活）。
          { op: 'TOUCH', varName: 'cpu_mat_a', costTicks: 80 },
          { op: 'TOUCH', varName: 'cpu_mat_b', costTicks: 60 },
          // 计算段结束后按逆序释放两块缓冲，进入下一轮。
          { op: 'FREE', varName: 'cpu_mat_b' },
          { op: 'FREE', varName: 'cpu_mat_a' },
        ],
      },
      { op: 'EXIT' },
    ],

    // 交互型：每 100 tick 定时唤醒，短处理 5~20 tick 后睡眠。
    wl_interactive: [
      {
        // 220 轮“睡眠等待 -> 短暂分配处理 -> 释放再睡”周期，周期约 110 tick。
        op: 'LOOP', times: 220, body: [
          // 先睡 100 tick 等待外部交互事件（睡眠期间不持有本轮工作缓冲）。
          { op: 'SLEEP', ticks: 100 },
          // 唤醒后申请两块小工作缓冲（512B 与 1KB）处理本次交互。
          { op: 'MALLOC', size: 512, saveAs: 'it_buf0' },
          { op: 'MALLOC', size: 1024, saveAs: 'it_buf1' },
          // 每块各做 5 微步轻量处理（合计 10 tick 工作段）。
          { op: 'TOUCH', varName: 'it_buf0', costTicks: 5 },
          { op: 'TOUCH', varName: 'it_buf1', costTicks: 5 },
          { op: 'FREE', varName: 'it_buf1' },
          { op: 'FREE', varName: 'it_buf0' },
        ],
      },
      { op: 'EXIT' },
    ],

    // 批处理：批次开始集中申请多个工作块，中段处理，批次末集中释放后短停顿。
    wl_batch: [
      {
        // 200 个批次循环：批首集中申请、批中处理、批末集中释放并睡 40 tick 批次间隔。
        op: 'LOOP', times: 200, body: [
          // 批次开头连续申请 8 个不同尺寸档工作块（512B×3、1KB×3、2KB×2），形成瞬时分配脉冲。
          { op: 'MALLOC', size: 512, saveAs: 'bt_b0' },
          { op: 'MALLOC', size: 512, saveAs: 'bt_b1' },
          { op: 'MALLOC', size: 1024, saveAs: 'bt_b2' },
          { op: 'MALLOC', size: 1024, saveAs: 'bt_b3' },
          { op: 'MALLOC', size: 2048, saveAs: 'bt_b4' },
          { op: 'MALLOC', size: 2048, saveAs: 'bt_b5' },
          { op: 'MALLOC', size: 512, saveAs: 'bt_b6' },
          { op: 'MALLOC', size: 1024, saveAs: 'bt_b7' },
          // 批次中段对其中 3 个代表块各做 20 tick 处理（期间 8 个块全部保持存活）。
          { op: 'TOUCH', varName: 'bt_b0', costTicks: 20 },
          { op: 'TOUCH', varName: 'bt_b2', costTicks: 20 },
          { op: 'TOUCH', varName: 'bt_b4', costTicks: 20 },
          // 批次末尾集中连续释放全部 8 个工作块，制造整片腾空机会。
          { op: 'FREE', varName: 'bt_b0' },
          { op: 'FREE', varName: 'bt_b1' },
          { op: 'FREE', varName: 'bt_b2' },
          { op: 'FREE', varName: 'bt_b3' },
          { op: 'FREE', varName: 'bt_b4' },
          { op: 'FREE', varName: 'bt_b5' },
          { op: 'FREE', varName: 'bt_b6' },
          { op: 'FREE', varName: 'bt_b7' },
          // 批次间空档睡眠 40 tick。
          { op: 'SLEEP', ticks: 40 },
        ],
      },
      { op: 'EXIT' },
    ],

    // 常驻服务：启动分配长寿配置池 + LISTEN 监听 fd，循环处理非阻塞连接与多调用点包缓冲。
    wl_daemon: [
      // 进程启动即分配 1KB 配置池且循环内从不释放（常驻长寿块，直到进程退出才回收）。
      { op: 'MALLOC', size: 1024, saveAs: 'dmn_cfg_pool' },
      // 创建 LISTEN 监听套接字句柄 fd_listen 并保存返回码。
      { op: 'SOCK', action: 'LISTEN', saveFdAs: 'fd_listen', saveResultAs: 'dmn_listen_rc' },
      {
        // 600 轮守护服务循环：非阻塞接连接 + 多站点短包缓冲 + 跨睡眠会话缓冲。
        op: 'LOOP', times: 600, body: [
          // 非阻塞 ACCEPT 尝试接入新连接，无连接时立即返回 EAGAIN 不阻塞守护主循环。
          { op: 'SOCK', action: 'ACCEPT', nonBlock: true, saveFdAs: 'fd_conn', saveResultAs: 'dmn_acc_rc' },
          // 包缓冲站点 0（256B，存活 4 tick 计算段）与站点 1（512B，存活 4 tick）是不同源码行 -> 不同静态分配站点。
          { op: 'MALLOC', size: 256, saveAs: 'dmn_pkt0' },
          { op: 'TOUCH', varName: 'dmn_pkt0', costTicks: 4 },
          { op: 'FREE', varName: 'dmn_pkt0' },
          { op: 'MALLOC', size: 512, saveAs: 'dmn_pkt1' },
          { op: 'TOUCH', varName: 'dmn_pkt1', costTicks: 4 },
          { op: 'FREE', varName: 'dmn_pkt1' },
          // 会话缓冲跨 20 tick SLEEP 持有（寿命横跨睡眠挂起段），醒后再释放。
          { op: 'MALLOC', size: 1024, saveAs: 'dmn_sess_buf' },
          { op: 'SLEEP', ticks: 20 },
          { op: 'FREE', varName: 'dmn_sess_buf' },
        ],
      },
      { op: 'EXIT' },
    ],

    // 实时任务：周期 100 tick，固定小缓冲 30 tick 计算段在 80 tick 截止时间内完成。
    wl_realtime: [
      {
        // 260 个周期循环：30 tick 计算 + 65 tick 睡眠合计约 95 tick 基础周期（叠加调度抢占接近 100 tick 周期）。
        op: 'LOOP', times: 260, body: [
          { op: 'MALLOC', size: 128, saveAs: 'rt_buf' },
          // 固定 30 tick 计算段：在周期预算内完成工作后及时释放 128B 小缓冲。
          { op: 'TOUCH', varName: 'rt_buf', costTicks: 30 },
          { op: 'FREE', varName: 'rt_buf' },
          { op: 'SLEEP', ticks: 65 },
        ],
      },
      { op: 'EXIT' },
    ],

    // T1 十六执行流混合工作脚本：长驻运行，兼顾短 I/O 与计算，不立即退出影响栈统计。
    t1_work: [
      // 每个执行流各自打开同一个文件键（内核句柄按执行流/进程语义管理），用于周期 I/O 读。
      { op: 'OPEN', fileKey: 't1_disk', saveFdAs: 'fd_t1' },
      {
        // 500 轮长驻工作循环：使 16 个执行流在 T1 统计窗口内保持活跃或挂起，不会因过早 EXIT 归还栈片。
        op: 'LOOP', times: 500, body: [
          { op: 'MALLOC', size: 512, saveAs: 't1_buf' },
          { op: 'TOUCH', varName: 't1_buf', costTicks: 12 },
          { op: 'IO_READ', fdVar: 'fd_t1', size: 256 },
          { op: 'FREE', varName: 't1_buf' },
          { op: 'SLEEP', ticks: 20 },
        ],
      },
      { op: 'EXIT' },
    ],

    // S3 流水线共享块生产者/消费者与协作原语模板。
    s3_producer: [
      {
        // 300 轮生产循环：同时向本进程本地队列与跨进程全局队列生产共享块，制造所有权跨线程移交。
        op: 'LOOP', times: 300, body: [
          // 申请共享块（shared: true，分配在共享 Slab 页并映射到共享页表）保存到 s3_p_local。
          { op: 'MALLOC', size: 512, saveAs: 's3_p_local', shared: true },
          // 互斥锁保护本地队列 push，防止多生产者并发入队竞争。
          { op: 'LOCK', mutexName: 's3_pipe_lock' },
          { op: 'PUSH_Q', queueName: 'pipe_local', varName: 's3_p_local' },
          { op: 'UNLOCK', mutexName: 's3_pipe_lock' },
          // 第二个独立调用点申请另一块共享内存 s3_p_global 投入全局队列（移交所有权给跨进程消费者）。
          { op: 'MALLOC', size: 512, saveAs: 's3_p_global', shared: true },
          { op: 'PUSH_Q', queueName: 'pipe_global', varName: 's3_p_global' },
          // 信号量投递与等待配对演示：POST 增加计数，随后 WAIT 获取许可（计数不足时挂起）。
          { op: 'SEM_POST', semName: 's3_prod_sem' },
          { op: 'SEM_WAIT', semName: 's3_prod_sem' },
          { op: 'SLEEP', ticks: 25 },
        ],
      },
      { op: 'EXIT' },
    ],
    // 本地队列消费者：从 pipe_local 取出跨流移交的共享块，处理 5 tick 后由当前消费者负责 FREE（所有权已转移）。
    s3_consumer_local: [
      {
        op: 'LOOP', times: 300, body: [
          // 从队列弹出块句柄存入 s3_c_local；若队列为空则阻塞挂起等待生产者投递（唤醒恢复不重抢锁）。
          { op: 'POP_Q', queueName: 'pipe_local', saveAs: 's3_c_local' },
          { op: 'TOUCH', varName: 's3_c_local', costTicks: 5 },
          { op: 'FREE', varName: 's3_c_local' },
          { op: 'SLEEP', ticks: 15 },
        ],
      },
      { op: 'EXIT' },
    ],
    // 全局队列消费者：在 302 号宿主进程主 KSE 上运行，消费 301 进程生产者推入 pipe_global 的跨进程共享块。
    s3_consumer_global: [
      {
        op: 'LOOP', times: 300, body: [
          { op: 'POP_Q', queueName: 'pipe_global', saveAs: 's3_c_global' },
          { op: 'TOUCH', varName: 's3_c_global', costTicks: 5 },
          { op: 'FREE', varName: 's3_c_global' },
          { op: 'SLEEP', ticks: 20 },
        ],
      },
      { op: 'EXIT' },
    ],
    // ULT 与 M:N UCB 共用工作脚本：互斥临界区内计算 + 每轮主动 YIELD 让出用户态调度。
    s3_ult_worker: [
      {
        op: 'LOOP', times: 300, body: [
          { op: 'MALLOC', size: 256, saveAs: 's3_u_buf' },
          // 锁保护临界区内 6 tick 计算段；ULT 在锁上阻塞只挂当前 UCB，不连带整个宿主 KSE。
          { op: 'LOCK', mutexName: 's3_ult_lock' },
          { op: 'TOUCH', varName: 's3_u_buf', costTicks: 6 },
          { op: 'UNLOCK', mutexName: 's3_ult_lock' },
          { op: 'FREE', varName: 's3_u_buf' },
          // 用户态主动让出：ULT/Fiber 回各自就绪队列，不触发内核态上下文切换计数。
          { op: 'YIELD' },
        ],
      },
      { op: 'EXIT' },
    ],
    // Fiber 非阻塞包处理脚本：全用 nonBlock=true 的 RECV 与 IO_READ 配合 YIELD 轮转，避免协程长期阻塞载体。
    s3_fiber_packet: [
      { op: 'OPEN', fileKey: 's3_fiber_io', saveFdAs: 'fd_s3_fib' },
      {
        op: 'LOOP', times: 800, body: [
          { op: 'MALLOC', size: 256, saveAs: 's3_f_buf' },
          // 非阻塞网络收包：无数据返回 -11（EAGAIN）时解释器自动触发一次 YIELD。
          { op: 'SOCK', action: 'RECV', nonBlock: true, saveResultAs: 's3_f_rc' },
          // 非阻塞磁盘读同样配 saveResultAs 读取返回码，避免同步阻塞 Fiber 执行。
          { op: 'IO_READ', fdVar: 'fd_s3_fib', size: 256, nonBlock: true, saveResultAs: 's3_f_iorc' },
          { op: 'FREE', varName: 's3_f_buf' },
          { op: 'YIELD' },
        ],
      },
      { op: 'EXIT' },
    ],

    // S5 快/慢寿命小槽位任务（持有期由计划 SpawnPlanItem.plannedHoldTicks 写入后 SLEEP -1 读取）与钉页 I/O 任务。
    s5_fast_task: [
      // S5 快任务：申请固定 512B 缓冲（与 S5 慢任务 1024B 在尺寸上也能区分，但主要区分维度是持有节拍）。
      { op: 'MALLOC', size: 512, saveAs: 's5_fast_buf' },
      // 按预填计划持有期睡眠（S5 快档 60~150 tick），睡满后释放并退出。
      { op: 'SLEEP', ticks: -1 },
      { op: 'FREE', varName: 's5_fast_buf' },
      { op: 'EXIT' },
    ],
    s5_slow_task: [
      // S5 慢任务：1024B 缓冲按预填计划持有期（2200~3600 tick）跨长睡眠持有，形成长期占用碎片压力。
      { op: 'MALLOC', size: 1024, saveAs: 's5_slow_buf' },
      { op: 'SLEEP', ticks: -1 },
      { op: 'FREE', varName: 's5_slow_buf' },
      { op: 'EXIT' },
    ],
    // S5 DMA 钉页 I/O 任务：配合磁盘阶段修饰器对携带 pinUserBuf 的读请求按概率钉住用户物理页。
    s5_io_pin_task: [
      { op: 'OPEN', fileKey: 's5_pin_disk', saveFdAs: 'fd_s5_pin' },
      {
        op: 'LOOP', times: 20, body: [
          { op: 'MALLOC', size: 1024, saveAs: 's5_pin_buf' },
          // IO_READ 显式指定 pinUserBuf=true 与 userBufVar='s5_pin_buf'：DMA 传输期间内存层将对应物理页 dmaPinCount 加一，禁止合并腾空。
          { op: 'IO_READ', fdVar: 'fd_s5_pin', size: 1024, pinUserBuf: true, userBufVar: 's5_pin_buf' },
          // 若读完解钉（或处于延迟回收态）则释放；钉页未完成时内核走延迟回收保证安全。
          { op: 'FREE', varName: 's5_pin_buf' },
          { op: 'SLEEP', ticks: 15 },
        ],
      },
      { op: 'EXIT' },
    ],
    // S5 四个服务宿主的基础稳态负载：每轮 1KB 申请 + 512B 读盘 + 释放 + 40 tick 睡眠，构成背景稳态占用。
    s5_steady_work: [
      { op: 'OPEN', fileKey: 's5_steady_disk', saveFdAs: 'fd_s5_st' },
      {
        op: 'LOOP', times: 250, body: [
          { op: 'MALLOC', size: 1024, saveAs: 's5_st_buf' },
          { op: 'IO_READ', fdVar: 'fd_s5_st', size: 512 },
          { op: 'FREE', varName: 's5_st_buf' },
          { op: 'SLEEP', ticks: 40 },
        ],
      },
      { op: 'EXIT' },
    ],
  };

  // 7 类负载按 WorkloadKind 规范名注册，同时登记 wl_* 与枚举原名别名方便场景与 UI 直接引用。
  // canonical 表把每个 WorkloadKind 映射到上面已定义的同一个数组引用（不复制数组，保持对象同源）。
  const canonical: Record<WorkloadKind, MicroInstr[]> = {
    IO_HEAVY: dict['wl_io_heavy']!,
    NET_SESSION: dict['wl_net_session']!,
    CPU_HEAVY: dict['wl_cpu_heavy']!,
    INTERACTIVE: dict['wl_interactive']!,
    BATCH: dict['wl_batch']!,
    DAEMON: dict['wl_daemon']!,
    REALTIME: dict['wl_realtime']!,
  };
  // 额外写入 'wl_xxx' 规范名与 'IO_HEAVY' 等枚举原名两个键，二者指向同一 MicroInstr[] 引用。
  for (const kind of Object.keys(WORKLOAD_TEMPLATE_NAMES) as WorkloadKind[]) {
    dict[WORKLOAD_TEMPLATE_NAMES[kind]] = canonical[kind];
    dict[kind] = canonical[kind];
  }

  // H-S1 六个独立来源站点：尺寸走非均匀抽取 -4，持有期由 SpawnPlanItem.plannedHoldTicks 预填。
  for (let i = 0; i < 6; i += 1) {
    // 六个模板函数名不同（hs1_site_0..5），因此虽然 MALLOC 标签都是 N0，拼出的 allocSiteId 却是 6 个不同站点。
    dict[`hs1_site_${i}`] = [
      // size: -4 从非均匀五档权重池（64~1024B）抽尺寸，测试非均匀尺寸分布下的寿命判断。
      { op: 'MALLOC', size: -4, saveAs: 'hs1_buf' },
      { op: 'SLEEP', ticks: -1 },
      { op: 'FREE', varName: 'hs1_buf' },
      { op: 'EXIT' },
    ];
  }

  // H-S2 跨阈值寿命、25% 共享队列移交与 50% 磁盘 / 50% 网络混合脚本。
  // 短/长参考任务模板：尺寸用 -1 从三档均匀池抽取，持有期读预填值后睡眠释放。
  dict['hs2_fast_work'] = [
    { op: 'MALLOC', size: -1, saveAs: 'hs2_f_buf' },
    { op: 'SLEEP', ticks: -1 },
    { op: 'FREE', varName: 'hs2_f_buf' },
    { op: 'EXIT' },
  ];
  dict['hs2_slow_work'] = [
    { op: 'MALLOC', size: -1, saveAs: 'hs2_s_buf' },
    { op: 'SLEEP', ticks: -1 },
    { op: 'FREE', varName: 'hs2_s_buf' },
    { op: 'EXIT' },
  ];
  // 25% 共享所有权移交脚本：申请共享块 -> 入队移交 -> 出队接手 -> 按持有期睡眠 -> 释放。
  dict['hs2_shared_cycle'] = [
    { op: 'MALLOC', size: 512, saveAs: 'hs2_sh_out', shared: true },
    // PUSH_Q 把句柄所有权转入共享队列 hs2_shared_q（队列操作本身完成所有权交接登记）。
    { op: 'PUSH_Q', queueName: 'hs2_shared_q', varName: 'hs2_sh_out' },
    { op: 'POP_Q', queueName: 'hs2_shared_q', saveAs: 'hs2_sh_in' },
    { op: 'SLEEP', ticks: -1 },
    { op: 'FREE', varName: 'hs2_sh_in' },
    { op: 'EXIT' },
  ];
  // 50% 非共享磁盘任务：先发起阻塞磁盘读，再按预填持有期继续跨边界持有缓冲后释放。
  dict['hs2_disk_task'] = [
    { op: 'OPEN', fileKey: 'hs2_disk_file', saveFdAs: 'fd_hs2_d' },
    { op: 'MALLOC', size: 512, saveAs: 'hs2_d_buf' },
    { op: 'IO_READ', fdVar: 'fd_hs2_d', size: 512 },
    { op: 'SLEEP', ticks: -1 },
    { op: 'FREE', varName: 'hs2_d_buf' },
    { op: 'EXIT' },
  ];
  // 50% 非共享网络任务：非阻塞接入套接字后进入阻塞 RECV 等待网络，再等计划持有期后释放。
  dict['hs2_net_task'] = [
    { op: 'SOCK', action: 'ACCEPT', nonBlock: true, saveFdAs: 'fd_hs2_n', saveResultAs: 'hs2_n_acc' },
    { op: 'MALLOC', size: 512, saveAs: 'hs2_n_buf' },
    { op: 'SOCK', action: 'RECV', nonBlock: false, saveResultAs: 'hs2_n_rc' },
    { op: 'SLEEP', ticks: -1 },
    { op: 'FREE', varName: 'hs2_n_buf' },
    { op: 'EXIT' },
  ];

  return dict;
}

// 模块级单例模板字典：进程内只构建一次，所有调用方共享同一套静态指令模板定义。
const TEMPLATES = buildTemplates();

export function getAllTemplates(): Record<string, MicroInstr[]> {
  return TEMPLATES;
}

export function getWorkloadTemplate(kind: WorkloadKind): MicroInstr[] {
  // 按 WorkloadKind 取对应的 wl_* 规范模板数组（非空断言保证 7 类枚举均已注册）。
  return TEMPLATES[WORKLOAD_TEMPLATE_NAMES[kind]]!;
}

// 统计未展开原始语法树中的 MALLOC 静态节点个数：递归进入 LOOP.body 但不乘以循环次数。
function countRawMallocNodes(items: MicroInstr[]): number {
  let count = 0;
  for (const item of items) {
    if (item.op === 'MALLOC') count += 1;
    else if (item.op === 'LOOP') count += countRawMallocNodes(item.body);
  }
  return count;
}

/** 定位目标函数唯一业务 MALLOC 主节点的静态 siteTag：原始树恰好 1 个节点且展开后 siteTag 唯一。 */
export function findSingleMallocSiteTag(funcName: string): string {
  // 先查模板是否存在，再校验未展开原始树里 MALLOC 节点数恰为 1。
  const template = TEMPLATES[funcName];
  if (!template) throw new Error('找不到模板函数：' + funcName);
  const rawCount = countRawMallocNodes(template);
  if (rawCount !== 1) throw new Error(`模板 ${funcName} 业务 MALLOC 主节点应为 1 个，实际为 ${rawCount}`);
  // 再走真实装载流程展开 LOOP，收集所有展开后 MALLOC 指令的 siteTag 到集合验证唯一性。
  const tags = new Set(
    loadFunction(template)
      .filter((item) => item.instr.op === 'MALLOC')
      .map((item) => item.siteTag),
  );
  if (tags.size !== 1) throw new Error(`模板 ${funcName} 装载后业务站点不唯一，共 ${tags.size} 个`);
  // 取出唯一标签并校验非空字符串，失败立即抛错而不返回猜测值。
  const tag = tags.values().next().value;
  if (typeof tag !== 'string' || tag.length === 0) throw new Error(`模板 ${funcName} 缺少有效 MALLOC 站点标签`);
  return tag;
}

function computeSite(funcName: string): string {
  // 用内核同一规范 buildAllocSiteId 拼出 `${funcName}@${siteTag}`，保证与运行时分配时使用的站点号完全一致。
  return buildAllocSiteId(funcName, findSingleMallocSiteTag(funcName));
}

// 以下站点常量全部通过真实模板装载结果动态计算（而非手写死 'N0' 字符串），模板改动后自动保持一致。
export const SITE_S2_SLOW: string = computeSite('slow_session_work');
export const SITE_S2_FAST: string = computeSite('fast_parse_loop');
export const SITE_S4_FAST: string = computeSite('ctx_fast');
export const SITE_S4_SLOW: string = computeSite('ctx_slow');
export const SITE_S6_BIZ: string = computeSite('biz_buf');

/** S5 与留出集辅助站点键（同样由真实装载结果计算）。 */
export const SITE_S5_FAST: string = computeSite('s5_fast_task');
export const SITE_S5_SLOW: string = computeSite('s5_slow_task');

export function getTemplateSites(): {
  SITE_S2_SLOW: string; SITE_S2_FAST: string; SITE_S4_FAST: string; SITE_S4_SLOW: string; SITE_S6_BIZ: string;
} {
  // 聚合返回 5 个主要实验站点键，供测试与场景配置一次性取用。
  return { SITE_S2_SLOW, SITE_S2_FAST, SITE_S4_FAST, SITE_S4_SLOW, SITE_S6_BIZ };
}
