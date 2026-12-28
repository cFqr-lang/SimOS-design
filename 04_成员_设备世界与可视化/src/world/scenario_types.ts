/** 场景纯数据计划类型（设计 §7.3、§7.4、§7.4.1）。场景生成器只产数据，两个 Kernel 实例加载同一对象即可同源对比。 */
import type { ProcessRole, WorkloadKind } from '../../../01_组长_架构与内核/src/core/types';

// 场景唯一标识枚举：S1~S6 正式场景、H-S1/H-S2 留出集、CUSTOM 自定义场景。
export type ScenarioId = 'S1' | 'S2' | 'S3' | 'S4' | 'S5' | 'S6' | 'H-S1' | 'H-S2' | 'CUSTOM';

// 世界通道批次中的单个分配项（由内核世界桥在 emitTick 时刻通过通道代表 KSE 发起）。
export interface PlannedBatchItem {
  // 项唯一键，格式为 emitTick:channelTag:批内下标，用于日志追踪与配对。
  itemKey: string;
  logicalTaskOrdinal: number; // 严格递增负整数 -1, -2, ...
  // 同一逻辑任务内同一分配站点的调用序号（由场景计划器预分配，供确定性寿命哈希混合）。
  siteCallOrdinalInTask: number;
  // 分配成功后句柄写入通道代表 KSE 局部变量表所用的变量名。
  varName: string;
  // 本次申请的载荷字节数（正整数，直接传给 sysAlloc）。
  sizeBytes: number;
  // 计划预计算的持有节拍数（分配成功后安排在该时长后自然释放）。
  plannedHoldTicks: number;
}

// 一次计划好的批量分配到达事件（同一时刻、同一进程通道、同一分配站点的一组分配项）。
export interface PlannedBatch {
  // 批次首次投递的模拟时刻（该时刻立即做首次尝试，失败再做有界重试）。
  emitTick: number;
  // 发起批次的目标进程 PID。
  pid: number;
  // 世界通道标签（如 main / fast / slow），决定由哪个代表 KSE 承载与持有句柄。
  channelTag: string;
  // 本批次所有项共享的静态分配站点号（函数名@静态节点标签），也是画像聚簇的上下文键组成部分。
  allocSiteId: string;
  // 本批次包含的分配项列表。
  items: PlannedBatchItem[];
}

// 初始进程规格：场景加载时一次性创建（或到达指定 createAtTick 时创建）的进程描述。
export interface InitialProcessSpec {
  pid: number;
  programName: string;
  ppid?: number;
  role?: ProcessRole;
  isKernelProcess?: boolean;
  // 负载类别标签（用于宿主属性展示与初始栈/行为先验，非寿命标签）。
  workloadKind?: WorkloadKind;
  priority?: number;
  createAtTick?: number; // 默认 0；S4 的 pid=601 为 600
  pureCarrier?: boolean; // true 时主 KSE 不另领用户栈（T1 纯载体夹具）
  mainScriptFunc?: string; // 主 KSE 默认执行脚本；长驻空载宿主可给睡眠循环模板
  skipUserStackOnMain?: boolean; // 同 pureCarrier 语义，命名清晰
  includeMainInLwpGroupTag?: string; // 主 KSE（应配 pureCarrier=true）兼任该 tag 的第一个 LWP 载体
}

// 初始线程/执行流规格：在指定进程内成批创建 count 个同脚本执行实体。
export interface InitialThreadSpec {
  // 承载模型：内核线程 KLT/KTHREAD、用户级线程 ULT、协程 FIBER、轻进程载体 LWP、用户态控制块 UCB。
  kind: 'KLT' | 'KTHREAD' | 'ULT' | 'FIBER' | 'LWP' | 'LWP_UCB';
  scriptFunc: string;
  count: number;
  pid: number;
  lwpGroupTag?: string; // 同一 tag 的 LWP 载体组与 UCB 组做静态绑定
  carrierGroupTag?: string; // ULT/FIBER 绑定到该 tag 的 LWP 载体组；缺省绑定进程主 KSE
  lwpCount?: number; // 为该 UCB 组新建多少个 LWP 载体（M:N 的 N）
  // 可选：为本批初始执行流统一预填的计划持有节拍数（供脚本 SLEEP -1 读取）。
  plannedHoldTicks?: number;
}

// 外部派生任务计划项：到达 emitTick 时按 arrivalSeq 顺序创建新执行流运行指定脚本。
export interface SpawnPlanItem {
  emitTick: number;
  arrivalSeq: number; // 外部到达序号 >=0 且 <100_000_000
  pid: number;
  kind: 'KLT' | 'ULT' | 'FIBER' | 'KTHREAD' | 'LWP' | 'LWP_UCB';
  scriptFunc: string;
  count: number;
  // 指定绑定到某个具体 KSE 上执行（如纯载体或特定承载约束）。
  bindKseId?: number;
  carrierGroupTag?: string;
  // 预填给该派生任务的计划持有节拍数，建流时写入局部变量表供 SLEEP -1 读取。
  plannedHoldTicks?: number; // Kernel 建流时写入 ctx.localVars.set('__plannedHoldTicks', v)
  // 若目标 PID 尚不存在，可随本项一并创建宿主进程（缺省由内核按空载宿主兜底创建）。
  createProcess?: {
    programName: string;
    role?: ProcessRole;
    isKernelProcess?: boolean;
    workloadKind?: WorkloadKind;
    priority?: number;
  };
}

// 世界通道绑定规格：把 (pid, channelTag) 映射到一个常驻的代表 KSE 来发起批量分配。
export interface WorldChannelSpec {
  pid: number;
  channelTag: string; // 'main' | 'fast' | 'slow'
  role: 'main' | 'klt'; // main 复用主 KSE，klt 额外建 1 个 KLT
}

// 磁盘阶段修饰器：在 [fromTick, toTick) 时间窗内对磁盘延迟与用户缓冲钉页概率施加确定性调整。
export interface DiskPhaseModifier {
  fromTick: number; // 含
  toTick: number; // 不含
  latencyMultiplierPermille: number; // 1500 = 延迟 +50%
  pinUserBufPermille: number; // 0..1000，按磁盘读序号确定性取模决定本读是否钉页
}

// 完整场景计划：纯数据、可 JSON 序列化，两个 Kernel 实例加载同一对象即可做同源确定性对比。
export interface ScenarioPlan {
  scenarioId: ScenarioId;
  name: string;
  durationTicks: number; // 默认 20000
  processes: InitialProcessSpec[];
  initialThreads: InitialThreadSpec[];
  spawnPlan: SpawnPlanItem[];
  worldChannels: WorldChannelSpec[];
  batchArrivalPlan: PlannedBatch[];
  diskModifiers: DiskPhaseModifier[];
}

// 全部正式场景 ID 列表（供 UI 下拉框、参数校验与批处理类型守卫共用）。
export const SCENARIO_IDS: readonly ScenarioId[] = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'H-S1', 'H-S2', 'CUSTOM'];
