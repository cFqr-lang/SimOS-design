import { Kernel } from '../../../01_组长_架构与内核/src/core/kernel';
import type { ExecContext, KSE, MicroInstr, UCB, WorkloadKind } from '../../../01_组长_架构与内核/src/core/types';
import { getWorkloadTemplate } from '../world/templates';
import {
  BEHAVIOR_TAG_TEXT, STATE_TEXT, blockReasonText, el, get2dContext,
  mustEl, permilleDual, setText, showGlobalToast,
} from './native_api';

type LabModel = 'KLT' | 'ULT' | 'LWP' | 'FIBER';

interface StackBaseline {
  model: LabModel;
  key: string;
  carrierLabel: string;
  ksPages: number;
  usPages: number;
  totalPages: number;
}

interface SwitchSample {
  ksw: number;
  usw: number;
  cascade: number;
}

interface LabUserNode {
  key: string;
  label: string;
  sub: string;
  state: string;
  boundKseId: number;
  cascade: boolean;
  isInitiator: boolean;
  pseudo: boolean;
}

// 实验室专用进程 PID 与两个实验微指令脚本的函数名常量
const LAB_PID = 9501;
const LAB_IO_FUNC = 'lab_io_once';
const LAB_CPU_FUNC = 'lab_cpu_loop';

// 磁盘 I/O 脚本：打开实验文件后循环 400 次分配 1KB 缓冲、同步阻塞读 8KB（钉住用户缓冲）、释放并空转 2 tick
const IO_SCRIPT: MicroInstr[] = [
  { op: 'OPEN', fileKey: 'simos_lab_disk_io', saveFdAs: 'lab_fd' },
  {
    op: 'LOOP',
    times: 400,
    body: [
      { op: 'MALLOC', size: 1024, saveAs: 'io_buf' },
      { op: 'IO_READ', fdVar: 'lab_fd', size: 8192, nonBlock: false, pinUserBuf: true, userBufVar: 'io_buf' },
      { op: 'FREE', varName: 'io_buf' },
      { op: 'TOUCH', varName: 'idle_var', costTicks: 2 },
    ],
  },
  { op: 'EXIT' },
];

// 纯计算对照脚本：长循环执行 5 tick 计算并主动让出 CPU，用于观察兄弟流是否仍能继续被调度
const CPU_SCRIPT: MicroInstr[] = [
  {
    op: 'LOOP',
    times: 60000,
    body: [
      { op: 'TOUCH', varName: 'idle_var', costTicks: 5 },
      { op: 'YIELD' },
    ],
  },
  { op: 'EXIT' },
];

// 四种对比线程模型列表及其在成本缓存与 DOM 标识中使用的短键名映射
const MODELS: readonly LabModel[] = ['KLT', 'ULT', 'LWP', 'FIBER'];

// 模型到成本缓存键名的映射表
const COST_KEYS: Record<LabModel, string> = {
  KLT: 'klt',
  ULT: 'ult',
  LWP: 'lwp',
  FIBER: 'fiber',
};

interface WorkloadRowSpec {
  kind: WorkloadKind;
  label: string;
  model: LabModel;
  modelText: string;
  threads: number;
  lwpN: number;
  priority: number;
}

// 七类真实负载画像规格：指定默认承载模型、工作执行流数、LWP 载体数与进程优先级
const WORKLOAD_SPECS: readonly WorkloadRowSpec[] = [
  { kind: 'IO_HEAVY', label: '重 I/O · 磁盘重 I/O 子类', model: 'KLT', modelText: 'KLT（1:1）', threads: 2, lwpN: 2, priority: 4 },
  { kind: 'NET_SESSION', label: '重 I/O · 网络长等会话子类', model: 'LWP', modelText: 'LWP（M:N，N=2）', threads: 8, lwpN: 2, priority: 4 },
  { kind: 'CPU_HEAVY', label: '计算密集', model: 'KLT', modelText: 'KLT（1:1）', threads: 2, lwpN: 2, priority: 5 },
  { kind: 'INTERACTIVE', label: '交互响应', model: 'ULT', modelText: 'ULT（M:1）', threads: 4, lwpN: 1, priority: 3 },
  { kind: 'BATCH', label: '后台批处理', model: 'LWP', modelText: 'LWP（M:N，N=2）', threads: 8, lwpN: 2, priority: 6 },
  { kind: 'DAEMON', label: '常驻服务', model: 'KLT', modelText: 'KLT 线程池（4 KLT）', threads: 4, lwpN: 2, priority: 5 },
  { kind: 'REALTIME', label: '实时约束', model: 'KLT', modelText: 'KLT（1:1 高优先级）', threads: 2, lwpN: 2, priority: 1 },
];

// 生成负载画像表格的单行初始占位 HTML，采样完成后按固定 id 回填各列实测值
function workloadRowHtml(spec: WorkloadRowSpec): string {
  const k = spec.kind;
  return `<tr id="wl-row-${k}" data-workload-kind="${k}">
    <td class="wrap">${spec.label}</td>
    <td id="wl-${k}-rep" class="wrap">PID ${6101 + WORKLOAD_SPECS.indexOf(spec)} · 采样中</td>
    <td>${spec.modelText}</td>
    <td id="wl-${k}-disk" class="mono">—</td>
    <td id="wl-${k}-net" class="mono">—</td>
    <td id="wl-${k}-burst" class="mono">—</td>
    <td id="wl-${k}-pages" class="mono">—</td>
    <td id="wl-${k}-life" class="wrap">—</td>
  </tr>`;
}

// 视图二精简实验室骨架：简洁顶部操作条 + 三层映射图与指标卡 + 底部双标签页切换成本表与负载画像表；
// 次级步进控制与静态载体数 N 收纳在 #v2-settings-modal 弹窗中。
export const VIEW2_HTML = `
  <div class="lab-toolbar panel">
    <span class="panel-title">线程模型实验室</span>
    <label class="cfg-item">模型
      <select id="lab-model-select" data-testid="lab-model-select" aria-label="实验室线程模型">
        <option value="KLT" selected>KLT（1:1 内核线程）</option>
        <option value="ULT">ULT（M:1 用户线程）</option>
        <option value="LWP">LWP（M:N 轻量进程/静态映射）</option>
        <option value="FIBER">FIBER（用户态协程）</option>
      </select>
    </label>
    <button id="btn-lab-io-block" data-testid="btn-lab-io-block" class="lab-btn-io">发起磁盘 I/O 阻塞</button>
    <button id="btn-lab-run-pause" data-testid="btn-lab-run-pause">▶ 开始实验室</button>
    <button id="btn-lab-reset" data-testid="btn-lab-reset">↻ 重置</button>
    <button id="btn-open-v2-settings" type="button">⚙ 步进与参数</button>
    <span class="clock-chip">lab tick: <strong id="lab-tick">0</strong></span>
  </div>

  <div class="view-scroll">
    <div class="lab-top-grid">
      <section class="panel lab-graph-card">
        <div class="panel-header compact">
          <h2>三层映射与执行流光图</h2>
          <span id="lab-graph-caption" class="muted" style="font-size:11px">静态映射连线不迁移 · 光点沿活跃连线流动</span>
        </div>
        <div class="lab-graph-wrap">
          <canvas id="lab-graph-canvas" data-testid="lab-graph-canvas" width="900" height="320"></canvas>
        </div>
      </section>

      <aside class="panel lab-metrics-card">
        <div class="panel-header compact"><h2>阻塞实验指标</h2><span id="lab-io-badge" class="state-pill state-READY">未发起 I/O</span></div>
        <div class="lab-metric-grid">
          <div class="lab-metric-box"><span>BLOCKED KSE</span><strong id="lab-blocked-kse">0</strong></div>
          <div class="lab-metric-box"><span>BLOCKED UCB</span><strong id="lab-blocked-ucb">0</strong></div>
          <div class="lab-metric-box"><span>连带停滞 UCB</span><strong id="lab-cascade-now">0</strong></div>
          <div class="lab-metric-box"><span>连带阻塞 tick</span><strong id="lab-cascade-ticks">0</strong></div>
          <div class="lab-metric-box"><span>内核切换</span><strong id="lab-k-switch">0</strong></div>
          <div class="lab-metric-box"><span>用户态切换</span><strong id="lab-u-switch">0</strong></div>
        </div>
        <div id="lab-verdict" class="lab-verdict" data-active="false" data-testid="lab-verdict">
          <div id="lab-verdict-main">点击上方“发起磁盘 I/O 阻塞”，观察兄弟执行流是否连带停滞。</div>
          <div id="lab-verdict-detail" class="muted" style="margin-top:4px;font-size:11px">KLT 4 线程 / ULT 4 UCB / LWP 16 UCB 静态绑定 N 个 LWP / FIBER 8 Fiber。</div>
        </div>
      </aside>
    </div>

    <section class="panel lab-bottom-tabs">
      <div class="panel-header compact">
        <div class="subtab-bar inline">
          <button id="tab-v2-cost" type="button" class="subtab-btn active">16 执行流成本对比</button>
          <button id="tab-v2-workload" type="button" class="subtab-btn">全形态负载画像矩阵</button>
        </div>
        <div style="display:flex;align-items:center;gap:8px">
          <span id="workload-status" class="muted" style="font-size:11px">首次进入自动采样</span>
          <button id="btn-workload-resample" type="button">重新采样</button>
        </div>
      </div>

      <div id="v2-pane-cost" class="table-wrap">
        <table class="data-table" id="cost-table" data-testid="cost-table">
          <colgroup><col style="width:21%"><col style="width:12%"><col style="width:12%"><col style="width:10%"><col style="width:24%"><col style="width:21%"></colgroup>
          <thead>
            <tr>
              <th>承载方式</th>
              <th>内核栈页片</th>
              <th>用户栈页片</th>
              <th>总栈片</th>
              <th>内核切换 vs 用户态切换</th>
              <th>连带阻塞 tick</th>
            </tr>
          </thead>
          <tbody>
            ${MODELS.map((m) => {
              const key = COST_KEYS[m];
              const carrier = m === 'KLT' ? '1:1 KLT（16 KLT）' : m === 'ULT' ? 'M:1 ULT（16 UCB / 1 KSE）' : m === 'LWP' ? 'M:N LWP（16 UCB / N=4 固定基准）' : '协作 FIBER（16 Fiber / 1 KSE）';
              return `<tr id="cost-row-${key}" data-cost-model="${m}">
                <td id="cost-${key}-carrier">${carrier}</td>
                <td id="cost-${key}-ks" class="mono">—</td>
                <td id="cost-${key}-us" class="mono">—</td>
                <td id="cost-${key}-total" class="mono">—</td>
                <td id="cost-${key}-switch" class="mono">—</td>
                <td id="cost-${key}-cascade" class="mono">—</td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
        <p class="card-footnote" style="padding:6px 8px">
          注：成本表四行均为独立的 16 执行流、400 tick 固定夹具实测（LWP 按 N=4 基准），与上方小人数实时实验室的瞬时读数口径不同。
        </p>
      </div>

      <div id="v2-pane-workload" class="table-wrap" hidden>
        <table class="data-table" id="workload-table" data-testid="workload-table">
          <colgroup><col style="width:16%"><col style="width:20%"><col style="width:12%"><col style="width:11%"><col style="width:11%"><col style="width:10%"><col style="width:8%"><col style="width:12%"></colgroup>
          <thead>
            <tr>
              <th>负载类型</th>
              <th>代表进程/线程</th>
              <th>实现模型</th>
              <th>磁盘阻塞比</th>
              <th>网络阻塞比</th>
              <th>平均 burst</th>
              <th>持有页片</th>
              <th>寿命推断</th>
            </tr>
          </thead>
          <tbody>${WORKLOAD_SPECS.map(workloadRowHtml).join('')}</tbody>
        </table>
      </div>
    </section>
  </div>

  <!-- 视图二参数与步进弹窗 -->
  <div id="v2-settings-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="v2-settings-title" hidden>
    <div class="modal-card settings-modal-card">
      <div class="modal-header">
        <h3 id="v2-settings-title">实验室参数与步进控制</h3>
        <button id="btn-close-v2-settings" class="modal-close" type="button" aria-label="关闭实验室设置">×</button>
      </div>
      <div class="modal-body">
        <div class="settings-section">
          <div class="settings-section-title">LWP 静态载体配置</div>
          <label class="settings-field">
            <span>LWP 静态载体数 N</span>
            <select id="lab-n-select" data-testid="lab-n-select" aria-label="LWP 载体数量 N">
              <option value="1">N = 1</option>
              <option value="2" selected>N = 2</option>
              <option value="4">N = 4</option>
              <option value="8">N = 8</option>
            </select>
          </label>
        </div>
        <div class="settings-section">
          <div class="settings-section-title">步进与重采样</div>
          <div class="control-row">
            <button id="btn-lab-step" type="button">单步 20 tick</button>
            <button id="btn-lab-advance-600" type="button">推进 600 tick 看累计</button>
            <button id="btn-lab-resample" data-testid="btn-lab-resample" class="primary">重算全模型对比</button>
          </div>
          <p id="v2-step-feedback" class="muted" style="font-size:11.5px;margin:6px 0 0"></p>
        </div>
        <p class="card-footnote" style="padding:8px 0 0">
          连带停滞按“宿主因某 UCB 内核阻塞而 BLOCKED，同载体其它 READY UCB 无法被调度”实时判定；理论栈片基准：KLT 64/32（96）、ULT 4/32（36）、LWP N=4 16/32（48）、FIBER 4/0（4）。
        </p>
        <div class="modal-footer-actions">
          <button id="btn-done-v2-settings" type="button" class="primary">完成</button>
        </div>
      </div>
    </div>
  </div>
`;

// 为执行上下文切换微指令脚本并清理现场：重置程序计数器、未完成微指令、调用栈帧与局部变量表
function assignContextScript(ctx: ExecContext, funcName: string): void {
  ctx.currentFunc = funcName;
  ctx.pc = 0;
  ctx.pendingOp = null;
  ctx.callFrames.length = 0;
  ctx.localVars.clear();
}

// 判定用户执行流是否处于“连带停滞”：宿主 KSE 因某个 UCB 发起内核阻塞而 BLOCKED，
// 且本 UCB 自身仍是 READY 态、又不是本次阻塞的发起者（自己想跑却因宿主被占而无法调度）
function isCascadeStopped(u: UCB, kseMap: Map<number, KSE>): boolean {
  const carrier = kseMap.get(u.boundKseId);
  if (!carrier || carrier.state !== 'BLOCKED' || carrier.blockedOnBehalfOfUtid === null) return false;
  return u.utid !== carrier.blockedOnBehalfOfUtid && u.state === 'READY';
}

// 构造圆角矩形路径：半径上限取 r 与宽、高一半的最小值，用四段 arcTo 圆弧顺次连接四条边
function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

// 绘制带可选虚线的有向连线：先画线段主体并恢复线型，再用 atan2 求方向角绘制实心三角箭头头部
function drawArrow(ctx: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number, color: string, dashed: boolean): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 1.35;
  ctx.setLineDash(dashed ? [5, 4] : []);
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  ctx.setLineDash([]);
  // 以连线终点为箭头尖端，按 ±0.5 弧度左右各展开一条边确定三角箭头两翼坐标
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const size = 5;
  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - size * Math.cos(angle - 0.5), y2 - size * Math.sin(angle - 0.5));
  ctx.lineTo(x2 - size * Math.cos(angle + 0.5), y2 - size * Math.sin(angle + 0.5));
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

export class LabView {
  labKernel: Kernel;
  private workloadKernel: Kernel | null = null;
  private labModel: LabModel = 'KLT';
  private labN = 2;
  private modalDraftN: number | null = null;
  private labRunning = false;
  private labTickDebt = 0;
  private frameNo = 0;
  private lastLabMetricsTs = -10000;
  private lastGraphDrawTs = -10000;

  private carrierIds: number[] = [];
  private initiatorKind: 'KSE' | 'UCB' = 'KSE';
  private initiatorId = -1;
  private initiatorKseId = -1;
  private ioTriggered = false;

  private baselines: Record<LabModel, StackBaseline>;
  private costCache: Partial<Record<LabModel, SwitchSample>> = {};
  private costCacheStarted = false;
  private costCacheRunning = false;
  private lastCostUiTs = -10000;
  private workloadSampling = false;
  private workloadSampledOnce = false;

  constructor(readonly root: HTMLElement) {
    // 注入实验室静态模板，并用独立临时内核预先实测四种模型的栈物理页片基准
    root.innerHTML = VIEW2_HTML;
    this.baselines = {
      KLT: this.measureStackBaseline('KLT'),
      ULT: this.measureStackBaseline('ULT'),
      LWP: this.measureStackBaseline('LWP'),
      FIBER: this.measureStackBaseline('FIBER'),
    };
    // 创建默认实验室内核并装载 KLT 夹具，随后绑定交互事件并完成首轮三处面板渲染
    this.labKernel = new Kernel({ rootSeed: 42, cpuCount: 4, policyGroup: 'G4_OURS', backgroundDaemons: false });
    this.setupLabFixture('KLT', 2);
    this.bindEvents();
    this.updateLabRunButton();
    this.updateCostTable();
    this.renderLabMetrics();
    this.drawGraph();

    // 延迟 120ms 在后台分批预计算四模型 16 流成本缓存，避免首屏渲染被同步仿真阻塞
    window.setTimeout(() => {
      void this.ensureCostCache();
    }, 120);
  }

  // 切换到实验室视图时调用：补齐成本缓存、首次进入自动采样七类负载画像并立即重绘三层图
  activate(): void {
    void this.ensureCostCache();
    if (!this.workloadSampledOnce) void this.sampleWorkloads();
    this.drawGraph();
  }

  private bindEvents(): void {
    // 切换线程模型下拉框：校验为四种合法模型之一后按当前 N 重建夹具、恢复自动运行并刷新全部面板
    mustEl<HTMLSelectElement>('lab-model-select').addEventListener('change', (e) => {
      const val = (e.currentTarget as HTMLSelectElement).value;
      if (val === 'KLT' || val === 'ULT' || val === 'LWP' || val === 'FIBER') {
        this.setupLabFixture(val, this.labN);
        this.labRunning = true;
        this.updateLabRunButton();
        this.renderLabMetrics();
        this.updateCostTable();
        this.drawGraph();
      }
    });
    // 弹窗内 LWP 静态载体数 N 下拉框：仅记录草稿，点“完成”后生效、点“×”取消回滚
    mustEl<HTMLSelectElement>('lab-n-select').addEventListener('change', (e) => {
      const n = Number((e.currentTarget as HTMLSelectElement).value);
      if ([1, 2, 4, 8].includes(n)) {
        this.modalDraftN = n;
      }
    });

    const updateStepFeedback = (): void => {
      const stats = this.collectLabStats();
      const snap = this.labKernel.getMetricsSnapshot();
      setText(
        mustEl('v2-step-feedback'),
        `当前 lab tick = ${this.labKernel.tick}，累计连带阻塞 = ${snap.carrierBlockCascadeTicks} tick，BLOCKED KSE = ${stats.blockedKse}`,
      );
    };

    // 点击“让其中一个线程发起磁盘 I/O 阻塞”：触发单发起者 I/O 注入与代表帧预跑
    mustEl<HTMLButtonElement>('btn-lab-io-block').addEventListener('click', () => this.triggerIoBlock());
    // 点击“暂停/继续实验室”：翻转运行开关并同步按钮文案与高亮状态
    mustEl<HTMLButtonElement>('btn-lab-run-pause').addEventListener('click', () => {
      this.labRunning = !this.labRunning;
      this.updateLabRunButton();
    });
    // 点击“单步 20 tick”：先暂停自动推进，精确步进 20 tick 后立刻刷新指标、成本表、三层图与弹窗内反馈
    mustEl<HTMLButtonElement>('btn-lab-step').addEventListener('click', () => {
      this.labRunning = false;
      this.updateLabRunButton();
      this.labKernel.step(20);
      this.renderLabMetrics();
      this.updateCostTable();
      this.drawGraph();
      updateStepFeedback();
    });
    // 点击“推进 600 tick 看累计”：不改变运行开关直接推进 600 tick，刷新面板并同步弹窗内反馈与 Toast
    mustEl<HTMLButtonElement>('btn-lab-advance-600').addEventListener('click', () => {
      this.labKernel.step(600);
      this.renderLabMetrics();
      this.updateCostTable();
      this.drawGraph();
      updateStepFeedback();
      showGlobalToast(`实验室已推进至 tick=${this.labKernel.tick}，累计连带阻塞 ${this.labKernel.getMetricsSnapshot().carrierBlockCascadeTicks} tick`, 'info');
    });
    // 点击“重置实验室”：按当前模型与 N 重建干净夹具、恢复自动运行并弹出复位提示
    mustEl<HTMLButtonElement>('btn-lab-reset').addEventListener('click', () => {
      this.setupLabFixture(this.labModel, this.labN);
      this.labRunning = true;
      this.updateLabRunButton();
      this.renderLabMetrics();
      this.updateCostTable();
      this.drawGraph();
      showGlobalToast('实验室已重置为干净夹具（所有兄弟流运行普通计算脚本）', 'info');
    });
    // 弹窗内：仅重算四模型 16 流成本对比表（不顺带触发耗时的七类负载画像重采样），完成后弹出提示
    mustEl<HTMLButtonElement>('btn-lab-resample').addEventListener('click', () => {
      void this.ensureCostCache(true).then(() => {
        showGlobalToast('四模型成本对比已按统一口径（16 流 400 tick）重算完成', 'success');
      });
    });
    // 点击负载矩阵右上角“重新采样”：只重新采样七类真实负载画像，不改动上方实验室内核
    mustEl<HTMLButtonElement>('btn-workload-resample').addEventListener('click', () => {
      void this.sampleWorkloads();
    });

    // 视图二设置与步进弹窗开关（对齐草稿式弹窗：点“×”/遮罩/Esc 回滚 N，点“完成”才应用并保留原运行状态）
    const v2Modal = mustEl('v2-settings-modal');
    const cancelV2Modal = (): void => {
      mustEl<HTMLSelectElement>('lab-n-select').value = String(this.labN);
      this.modalDraftN = null;
      v2Modal.hidden = true;
    };
    mustEl('btn-open-v2-settings').addEventListener('click', () => {
      this.modalDraftN = this.labN;
      mustEl<HTMLSelectElement>('lab-n-select').value = String(this.labN);
      updateStepFeedback();
      v2Modal.hidden = false;
    });
    mustEl('btn-close-v2-settings').addEventListener('click', cancelV2Modal);
    mustEl('btn-done-v2-settings').addEventListener('click', () => {
      const draftN = this.modalDraftN;
      this.modalDraftN = null;
      if (draftN !== null && draftN !== this.labN) {
        this.labN = draftN;
        this.setupLabFixture(this.labModel, draftN);
        this.renderLabMetrics();
        this.updateCostTable();
        this.drawGraph();
      }
      v2Modal.hidden = true;
    });
    v2Modal.addEventListener('click', (event) => {
      if (event.target === v2Modal) cancelV2Modal();
    });
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !v2Modal.hidden) cancelV2Modal();
    });

    // 底部双表格标签切换：16 流成本对比表 vs 全形态负载画像矩阵
    const tabCost = mustEl('tab-v2-cost');
    const tabWorkload = mustEl('tab-v2-workload');
    const paneCost = mustEl('v2-pane-cost');
    const paneWorkload = mustEl('v2-pane-workload');
    tabCost.addEventListener('click', () => {
      tabCost.classList.add('active');
      tabWorkload.classList.remove('active');
      paneCost.hidden = false;
      paneWorkload.hidden = true;
    });
    tabWorkload.addEventListener('click', () => {
      tabWorkload.classList.add('active');
      tabCost.classList.remove('active');
      paneWorkload.hidden = false;
      paneCost.hidden = true;
    });
  }

  // 同步实验室运行按钮的文案与 active 高亮类，使按钮外观与 labRunning 状态一致
  private updateLabRunButton(): void {
    const btn = mustEl<HTMLButtonElement>('btn-lab-run-pause');
    setText(btn, this.labRunning ? '⏸ 暂停实验室' : '▶ 开始实验室');
    btn.classList.toggle('active', this.labRunning);
  }

  // 实测某模型标准夹具的内核栈与用户栈物理页片数：新建临时裸内核装载 T1 夹具后逐栈块统计 pfns 长度
  private measureStackBaseline(model: LabModel): StackBaseline {
    const k = new Kernel({ rootSeed: 42, cpuCount: 4, policyGroup: 'G4_OURS', backgroundDaemons: false });
    k.loadT1Fixture(model);
    // 用 Set 记录已统计过的栈块 blockId，避免宿主与多个 UCB 共享同一用户栈块时被重复累加
    const counted = new Set<number>();
    let ksPages = 0;
    let usPages = 0;
    for (const s of k.threads.allKses()) {
      if (s.kernelStackBlockId > 0 && !counted.has(s.kernelStackBlockId)) {
        counted.add(s.kernelStackBlockId);
        ksPages += k.memory.getBlock(s.kernelStackBlockId)?.pfns.length ?? 0;
      }
      if (s.userStackBlockId > 0 && !counted.has(s.userStackBlockId)) {
        counted.add(s.userStackBlockId);
        usPages += k.memory.getBlock(s.userStackBlockId)?.pfns.length ?? 0;
      }
    }
    // 第二轮遍历所有 UCB 的用户栈块，补齐未直接挂在 KSE 上的用户栈并计入用户栈页数
    for (const u of k.threads.allUcbs()) {
      if (u.userStackBlockId > 0 && !counted.has(u.userStackBlockId)) {
        counted.add(u.userStackBlockId);
        usPages += k.memory.getBlock(u.userStackBlockId)?.pfns.length ?? 0;
      }
    }
    // 组装成本表首列的承载方式说明标签并汇总总栈片数
    const carrierLabel = model === 'KLT'
      ? '1:1 KLT（16 KLT）'
      : model === 'ULT'
        ? 'M:1 ULT（16 UCB / 1 KSE）'
        : model === 'LWP'
          ? 'M:N LWP（16 UCB / N=4 基准）'
          : '协作 FIBER（16 Fiber / 1 KSE）';
    return { model, key: COST_KEYS[model], carrierLabel, ksPages, usPages, totalPages: ksPages + usPages };
  }

  // 重建实验室干净夹具：回写下拉框值，新建 4 核 G4 内核、注册 I/O 与 CPU 微指令脚本并创建纯载体宿主进程
  private setupLabFixture(model: LabModel, n: number): void {
    this.labModel = model;
    this.labN = n;
    mustEl<HTMLSelectElement>('lab-model-select').value = model;
    mustEl<HTMLSelectElement>('lab-n-select').value = String(n);

    // pureCarrier + skipUserStackOnMain 让主线程只作宿主壳，工作负载全部交给后续显式创建的 KLT/UCB
    const k = new Kernel({ rootSeed: 42, cpuCount: 4, policyGroup: 'G4_OURS', backgroundDaemons: false });
    // 注册实验脚本并把宿主主线程设为 host_idle_loop，避免主线程本身参与后续 I/O 或 CPU 脚本竞争
    k.loadScript(LAB_IO_FUNC, IO_SCRIPT);
    k.loadScript(LAB_CPU_FUNC, CPU_SCRIPT);
    k.createProcess(`Lab_${model}`, LAB_PID, 5, {
      pureCarrier: true,
      skipUserStackOnMain: true,
      mainScriptFunc: 'host_idle_loop',
      workloadKind: 'IO_HEAVY',
    });
    // 记录宿主主 KSE 编号，并清空载体列表与发起者三元组记录
    const hostKseId = k.threads.byPid(LAB_PID)[0]?.kseId ?? -1;
    this.carrierIds = [];
    this.initiatorKind = 'KSE';
    this.initiatorId = -1;
    this.initiatorKseId = -1;

    // KLT（1:1）分支：创建 4 个独立内核线程作为载体，选第 1 个 KSE 作为唯一 I/O 发起者
    if (model === 'KLT') {
      for (let i = 0; i < 4; i += 1) {
        const id = k.createKlt(LAB_PID, LAB_CPU_FUNC);
        if (id > 0) this.carrierIds.push(id);
      }
      const first = this.carrierIds[0] ?? -1;
      this.initiatorKind = 'KSE';
      this.initiatorId = first;
      this.initiatorKseId = first;
    } else if (model === 'LWP') {
      // LWP（M:N）分支：先创建 N 个 LWP 内核载体（兜底宿主 KSE），再创建 16 个 UCB 按 i % N 静态轮询绑定
      for (let i = 0; i < n; i += 1) {
        const id = k.spawnLwp(LAB_PID, LAB_CPU_FUNC);
        if (id > 0) this.carrierIds.push(id);
      }
      const carriers = this.carrierIds.length > 0 ? this.carrierIds : [hostKseId];
      for (let i = 0; i < 16; i += 1) {
        const bound = carriers[i % carriers.length] ?? hostKseId;
        const utid = k.createUlt(LAB_PID, bound, LAB_CPU_FUNC);
        // 仅把第 0 个 UCB 记为 I/O 发起者，同时记录它绑定的 LWP 载体编号
        if (i === 0 && utid > 0) {
          this.initiatorKind = 'UCB';
          this.initiatorId = utid;
          this.initiatorKseId = bound;
        }
      }
    } else {
      // ULT（M:1）与 FIBER（协程）分支：载体只有宿主 KSE，分别建 4 个 UCB 或 8 个 Fiber，第 0 个为发起者
      this.carrierIds = hostKseId > 0 ? [hostKseId] : [];
      const count = model === 'ULT' ? 4 : 8;
      for (let i = 0; i < count; i += 1) {
        const utid = model === 'ULT'
          ? k.createUlt(LAB_PID, hostKseId, LAB_CPU_FUNC)
          : k.createFiber(LAB_PID, hostKseId, LAB_CPU_FUNC);
        if (i === 0 && utid > 0) {
          this.initiatorKind = 'UCB';
          this.initiatorId = utid;
          this.initiatorKseId = hostKseId;
        }
      }
    }

    // 用新装配好的内核替换实验室内核引用，并复位 I/O 已触发标记与步进时间欠账
    this.labKernel = k;
    this.ioTriggered = false;
    this.labTickDebt = 0;
  }

  // 判断当前指定发起者是否正处于 DISK_IO 阻塞态（按发起者是 KSE 还是 UCB 分别查表）
  private isInitiatorDiskBlocked(): boolean {
    if (this.initiatorKind === 'KSE') {
      const kse = this.labKernel.threads.getKse(this.initiatorId);
      return kse?.state === 'BLOCKED' && kse.blockReason === 'DISK_IO';
    }
    const ucb = this.labKernel.threads.getUcb(this.initiatorId);
    return ucb?.state === 'BLOCKED' && ucb.blockReason === 'DISK_IO';
  }

  // 发起单流磁盘 I/O 阻塞实验：先重置干净夹具保证可重复，再只把发起者的执行脚本改为 IO_SCRIPT
  private triggerIoBlock(): void {
    this.setupLabFixture(this.labModel, this.labN);
    const k = this.labKernel;
    // 根据发起者类型（内核 KSE 或用户 UCB）定位其执行上下文并切换为磁盘 I/O 脚本，兄弟流保持 CPU 脚本
    if (this.initiatorKind === 'KSE') {
      const kse = k.threads.getKse(this.initiatorId);
      if (kse) assignContextScript(kse.execContext, LAB_IO_FUNC);
    } else {
      const ucb = k.threads.getUcb(this.initiatorId);
      if (ucb) assignContextScript(ucb.execContext, LAB_IO_FUNC);
    }
    // 标记 I/O 实验已触发并恢复自动运行，预跑结束后由帧循环继续推进观察 I/O 间隙与累计指标
    this.ioTriggered = true;
    this.labRunning = true;
    this.updateLabRunButton();

    // 预跑至发起者明确处于 DISK_IO 阻塞的代表帧（典型 20~30 tick，上限 120 tick 兜底）
    // 逐 tick 推进且至少跑满 20 tick，一旦发起者进入 DISK_IO 阻塞立即停止，把画面定格在代表性时刻
    for (let i = 0; i < 120; i += 1) {
      k.step(1);
      if (k.tick >= 20 && this.isInitiatorDiskBlocked()) break;
    }
    // 同步更新当前模型的成本缓存并立即刷新指标卡、成本表和三层连线图
    this.costCache[this.labModel] = this.runFixed16CostExperiment(this.labModel);
    this.renderLabMetrics();
    this.updateCostTable();
    this.drawGraph();
    showGlobalToast(`已让单个发起者发起磁盘 I/O（预跑至 tick=${k.tick}），实验室继续推进并累计指标`, 'success');
  }

  // 固定 16 执行流成本实验：独立内核装载标准 T1 夹具，让第 1 条流跑磁盘 I/O、其余流跑 CPU 循环共 400 tick
  private runFixed16CostExperiment(model: LabModel): SwitchSample {
    const k = new Kernel({ rootSeed: 42, cpuCount: 4, policyGroup: 'G4_OURS', backgroundDaemons: false });
    k.loadT1Fixture(model);
    k.loadScript('lab_cost_io', IO_SCRIPT);
    k.loadScript('lab_cost_cpu', CPU_SCRIPT);
    // 优先给 UCB 分配脚本（用户线程模型下按 16 UCB 计），无 UCB 时退化为给活跃 KSE 分配脚本
    const kses = k.threads.allKses().filter((s) => s.state !== 'TERMINATED' && !s.worldDriven);
    const ucbs = k.threads.allUcbs().filter((u) => u.state !== 'TERMINATED');
    if (ucbs.length > 0) {
      ucbs.forEach((u, i) => assignContextScript(u.execContext, i === 0 ? 'lab_cost_io' : 'lab_cost_cpu'));
    } else {
      kses.forEach((s, i) => assignContextScript(s.execContext, i === 0 ? 'lab_cost_io' : 'lab_cost_cpu'));
    }
    // 推进 400 tick 后采集内核切换次数 ksw、用户态切换次数 usw 与连带阻塞 tick 累计
    k.step(400);
    const m = k.getMetricsSnapshot();
    return { ksw: m.contextSwitchCount, usw: m.ultSwitchCount, cascade: m.carrierBlockCascadeTicks };
  }

  // 异步补齐四模型固定 16 流成本缓存：用定时器让出主线程逐个计算，避免一次性同步跑四组仿真卡住界面
  private async ensureCostCache(force = false): Promise<void> {
    // 防重入：已有缓存任务正在执行直接返回；非强制重算且四模型均已有缓存也直接返回
    if (this.costCacheRunning) return;
    if (!force && MODELS.every((m) => this.costCache[m])) return;
    this.costCacheRunning = true;
    try {
      for (const m of MODELS) {
        if (!force && this.costCache[m]) continue;
        // 每计算一个模型前先挂起让出事件循环，算完立即回填成本表对应行并解除占用感
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
        this.costCache[m] = this.runFixed16CostExperiment(m);
        this.updateCostTable();
      }
    } finally {
      // 无论成功或异常都释放运行锁并标记已启动过缓存流程
      this.costCacheRunning = false;
      this.costCacheStarted = true;
    }
    void this.costCacheStarted;
  }

  // 刷新固定 16 流成本表：栈片列恒取实测基准；当前模型行取实时实验室数据，其余行取 400 tick 预实验缓存
  private updateCostTable(): void {
    for (const m of MODELS) {
      const key = COST_KEYS[m];
      const base = this.baselines[m];
      setText(mustEl(`cost-${key}-carrier`), base.carrierLabel);
      setText(mustEl(`cost-${key}-ks`), String(base.ksPages));
      setText(mustEl(`cost-${key}-us`), String(base.usPages));
      setText(mustEl(`cost-${key}-total`), String(base.totalPages));
      const row = mustEl(`cost-row-${key}`);
      // 把内核栈与用户栈片数写入行 dataset 供自动化断言，同时切换当前模型所在行的高亮样式
      row.dataset.ksPages = String(base.ksPages);
      row.dataset.usPages = String(base.usPages);
      row.classList.toggle('row-current', m === this.labModel);
      // 四行统一读取固定 16 流 400 tick 实验缓存，保证同口径横向可比与重算刷新一致
      const cached = this.costCache[m];
      setText(mustEl(`cost-${key}-switch`), cached ? `${cached.ksw} vs ${cached.usw}` : '采样中…');
      setText(mustEl(`cost-${key}-cascade`), cached ? String(cached.cascade) : '—');
      row.dataset.source = cached ? 'fixture-400t' : 'loading';
    }
  }

  // 汇总当前实验室统计实体与计数：载体 KSE 列表、本实验进程未终止的 UCB 列表及三类阻塞计数
  private collectLabStats(): {
    kses: KSE[]; ucbs: UCB[]; kseMap: Map<number, KSE>;
    blockedKse: number; blockedUcb: number; cascadeNow: number;
  } {
    // 只保留 carrierIds 中尚未终止的载体 KSE（ULT/FIBER 下为宿主主 KSE，LWP 下为 N 个 LWP）
    const kses = this.carrierIds
      .map((id) => this.labKernel.threads.getKse(id))
      .filter((k): k is KSE => Boolean(k && k.state !== 'TERMINATED'));
    // 建立全内核 KSE 编号索引表以便按 boundKseId 查宿主状态，并筛出 LAB_PID 下的活跃 UCB
    const kseMap = new Map<number, KSE>();
    for (const k of this.labKernel.threads.allKses()) kseMap.set(k.kseId, k);
    const ucbs = this.labKernel.threads.allUcbs().filter((u) => u.pid === LAB_PID && u.state !== 'TERMINATED');
    // 分别统计 BLOCKED 的载体数、BLOCKED 的 UCB 数，以及因宿主被占而连带停滞的 READY UCB 数
    const blockedKse = kses.filter((s) => s.state === 'BLOCKED').length;
    const blockedUcb = ucbs.filter((u) => u.state === 'BLOCKED').length;
    const cascadeNow = ucbs.filter((u) => isCascadeStopped(u, kseMap)).length;
    return { kses, ucbs, kseMap, blockedKse, blockedUcb, cascadeNow };
  }

  // 渲染右侧实时指标卡：六个数值格、I/O 状态徽章、当前模型连带阻塞判语与底部图注信息
  private renderLabMetrics(): void {
    const { kses, ucbs, blockedKse, blockedUcb, cascadeNow } = this.collectLabStats();
    const m = this.labKernel.getMetricsSnapshot();
    // 刷新 lab tick 与六个数值指标格：两类阻塞实体数、当前连带停滞数、累计连带 tick、两类切换次数
    setText(mustEl('lab-tick'), String(this.labKernel.tick));
    setText(mustEl('lab-blocked-kse'), String(blockedKse));
    setText(mustEl('lab-blocked-ucb'), String(blockedUcb));
    setText(mustEl('lab-cascade-now'), String(cascadeNow));
    setText(mustEl('lab-cascade-ticks'), String(m.carrierBlockCascadeTicks));
    setText(mustEl('lab-k-switch'), String(m.contextSwitchCount));
    setText(mustEl('lab-u-switch'), String(m.ultSwitchCount));

    // 根据是否已触发 I/O 实验切换徽章的样式类与文案，并同步判语面板的 data-active 标记
    const badge = mustEl('lab-io-badge');
    badge.className = this.ioTriggered ? 'state-pill state-BLOCKED' : 'state-pill state-READY';
    setText(badge, this.ioTriggered ? 'I/O 实验运行中' : '普通负载运行中');
    const verdict = mustEl('lab-verdict');
    verdict.dataset.active = this.ioTriggered ? 'true' : 'false';

    // 按四种模型分别给出 I/O 连带影响结论：KLT 独立内核调度互不影响，ULT 宿主阻塞拖累全部 UCB，
    // LWP 只波及发起者所在的那个 LWP 载体，FIBER 依赖用户态协作让出而不主动陷入内核阻塞
    const mainText = (() => {
      if (this.labModel === 'KLT') return '仅发起者 KSE 阻塞，3 个兄弟 KLT 继续并行';
      if (this.labModel === 'ULT') return '宿主 KSE 被连带挂起，同组 UCB 全部连带停滞（M:1 内核级连带）';
      if (this.labModel === 'LWP') return `仅该 LWP 上的 UCB 连带停滞，其它 LWP 上 UCB 继续流动（N=${this.labN}）`;
      return this.ioTriggered
        ? 'Fiber 共享单宿主，磁盘 I/O 阻塞同样连带卡住全部兄弟 Fiber；因依赖主动 YIELD、切换不积极，连带停滞时间更长。'
        : 'Fiber 共享单宿主、靠主动 YIELD 协作切换';
    })();
    // 未触发 I/O 时在结论末尾追加操作引导；随后写入判语详情与右上角图注（模型、N 与节点规模）
    setText(mustEl('lab-verdict-main'), this.ioTriggered ? mainText : `${mainText}（点击上方按钮注入单发起者磁盘 I/O 验证）`);

    // 组装发起者身份描述（KSE 直接写编号，UCB/Fiber 附带绑定宿主 KSE 编号），并按是否触发区分详情文案
    const initiatorDesc = this.initiatorKind === 'KSE'
      ? `发起者 KSE#${this.initiatorId}`
      : `发起者 ${this.labModel === 'FIBER' ? 'Fiber' : 'UCB'}#${this.initiatorId}（绑定宿主 KSE#${this.initiatorKseId}）`;
    const detail = this.ioTriggered
      ? `${initiatorDesc}：当前${this.isInitiatorDiskBlocked() ? '正处于 DISK_IO 阻塞' : '处于 I/O 间隙计算/唤醒推进'}；实验室范围 KSE 阻塞 ${blockedKse}/${kses.length}、UCB 阻塞 ${blockedUcb}/${ucbs.length}、连带停滞 UCB ${cascadeNow}；累计连带阻塞 ${m.carrierBlockCascadeTicks} tick、内核切换 ${m.contextSwitchCount}、用户态切换 ${m.ultSwitchCount}。`
      : `预置夹具：KLT 4 个（1 发起者+3 兄弟）、ULT 1 宿主+4 UCB、LWP 16 UCB→${this.labN} LWP、FIBER 1 宿主+8 Fiber。点击 I/O 按钮后立即预跑至 DISK_IO 代表帧并继续自动推进。`;
    setText(mustEl('lab-verdict-detail'), detail);
    setText(mustEl('lab-graph-caption'), `${this.labModel} · ${this.labN === 1 && this.labModel === 'LWP' ? 'N=1' : `N=${this.labN}`} · 节点 ${kses.length} KSE / ${ucbs.length} UCB`);
  }

  // 绘制三层实时节点连线与执行流光图：上层用户流、中层 KSE/LWP、底层虚拟 CPU 核及层间映射关系
  private drawGraph(): void {
    const canvas = mustEl<HTMLCanvasElement>('lab-graph-canvas');
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(360, Math.floor(rect.width || 900));
    const h = Math.max(270, Math.floor(rect.height || 310));
    // 按设备像素比（上限 2）同步画布物理分辨率并设置变换矩阵，保证高分屏下文字与线条清晰
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = get2dContext(canvas);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#F8FAFC';
    ctx.fillRect(0, 0, w, h);

    const { kses, ucbs, kseMap, cascadeNow } = this.collectLabStats();
    const ksePos = new Map<number, { x: number; y: number; w: number; h: number }>();
    const cpuPos: Array<{ x: number; y: number; w: number; h: number }> = [];

    // 三层纵向中心基线比例：用户层 27%、内核层 57%、CPU 层 85%
    const yU = h * 0.27;
    const yK = h * 0.57;
    const yC = h * 0.85;

    // 内部辅助函数：在指定层带基线上方画左侧彩色竖条、主标题与紧随其后的灰色副标题
    const drawBand = (baselineY: number, title: string, subtitle: string, color: string): void => {
      ctx.fillStyle = color;
      ctx.fillRect(10, baselineY - 10, 3, 11);
      ctx.font = '600 11px "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText(title, 20, baselineY);
      const titleWidth = ctx.measureText(title).width;
      ctx.font = '10px "Microsoft YaHei", sans-serif';
      ctx.fillStyle = '#475569';
      ctx.fillText(subtitle, 20 + titleWidth + 10, baselineY);
    };

    // 绘制三层标题带：KLT 模式下特别注明用户层为虚线投影，中层标注 16KB 内核栈与 kernelDebtTicks 含义
    drawBand(yU - 38, '上层：用户线程 UCB / Fiber', this.labModel === 'KLT' ? '（1:1 KLT 无独立 UCB：虚线框为用户流投影）' : `（${ucbs.length} 个用户执行流）`, '#0284C7');
    drawBand(yK - 49, '中层：内核实体 KSE / LWP', '（16KB 内核栈 4 片 · kernelDebtTicks）', '#059669');
    drawBand(Math.min(h - 4, yC + 32), '底层：虚拟 CPU 核', `（${this.labKernel.getConfig().cpuCount} 个虚拟核）`, '#D97706');

    // 用户层节点（KLT 以用户执行流投影补齐三层视图）
    const userNodes: LabUserNode[] = ucbs.length > 0
      ? ucbs.map((u) => {
        const cascade = isCascadeStopped(u, kseMap);
        // 副标签优先级：连带停滞 > 阻塞原因（取空格前短词） > 状态中文名；同时标记是否为发起者与真实节点
        return {
          key: `u-${u.utid}`,
          label: u.model === 'FIBER' ? `Fiber#${u.utid}` : `UCB#${u.utid}`,
          sub: cascade ? '连带停滞' : u.state === 'BLOCKED' ? blockReasonText(u.blockReason).split(' ')[0]! : `${STATE_TEXT[u.state] ?? u.state}`,
          state: u.state,
          boundKseId: u.boundKseId,
          cascade,
          isInitiator: this.initiatorKind === 'UCB' && u.utid === this.initiatorId,
          pseudo: false,
        };
      })
      // KLT 无独立 UCB 时把每个 KSE 映射为用户层伪投影节点（pseudo=true），保证三层结构完整可比
      : kses.map((s) => ({
        key: `uk-${s.kseId}`,
        label: `流→KSE#${s.kseId}`,
        sub: s.state === 'BLOCKED' ? blockReasonText(s.blockReason).split(' ')[0]! : (s.model === 'KLT' ? 'KLT 用户执行流' : s.state),
        state: s.state,
        boundKseId: s.kseId,
        cascade: false,
        isInitiator: this.initiatorKind === 'KSE' && s.kseId === this.initiatorId,
        pseudo: true,
      }));

    // 计算用户层节点框宽度（限制在 44~96px）与每个用户流节点的横向均匀槽位中心坐标
    const userBoxW = Math.min(96, Math.max(44, (w - 30) / Math.max(1, userNodes.length) - 7));
    const userCenters = new Map<string, { x: number; y: number }>();
    userNodes.forEach((u, i) => {
      const slot = (w - 24) / Math.max(1, userNodes.length);
      const cx = 12 + slot * (i + 0.5);
      userCenters.set(u.key, { x: cx, y: yU });
    });

    // 计算中层 KSE/LWP 框的槽位间距、框尺寸（宽 72~126、高 50）并记录每个载体的中心与尺寸
    const kseSlot = (w - 30) / Math.max(1, kses.length);
    const kseBoxW = Math.min(126, Math.max(72, kseSlot - 10));
    const kseBoxH = 50;
    const yKTop = yK - kseBoxH / 2;
    kses.forEach((s, i) => {
      const cx = 15 + kseSlot * (i + 0.5);
      ksePos.set(s.kseId, { x: cx, y: yK, w: kseBoxW, h: kseBoxH });
    });

    // 按内核配置的虚拟 CPU 核数均匀排布底层 CPU 槽位（框宽上限 150、高 38）
    const cpuCount = this.labKernel.getConfig().cpuCount;
    const cpuSlot = (w - 40) / Math.max(1, cpuCount);
    const cpuBoxW = Math.min(150, cpuSlot - 14);
    const cpuBoxH = 38;
    const yCTop = yC - cpuBoxH / 2;
    for (let i = 0; i < cpuCount; i += 1) {
      cpuPos.push({ x: 20 + cpuSlot * (i + 0.5), y: yC, w: cpuBoxW, h: cpuBoxH });
    }

    // 连线先画（位于节点下方）
    // 光点流动相位以帧号驱动，避免依赖挂钟时间；相位取值范围 [0,1) 表示光点在线段上的插值位置
    const flowPhaseBase = this.frameNo * 0.017;
    for (const u of userNodes) {
      const from = userCenters.get(u.key);
      const to = ksePos.get(u.boundKseId);
      if (!from || !to) continue;
      const kse = kseMap.get(u.boundKseId);
      // 停滞判定：UCB 连带停滞、UCB 自身阻塞或宿主 KSE 阻塞均使连线停滞；停滞画虚线并停止流光点
      const stalled = u.cascade || u.state === 'BLOCKED' || kse?.state === 'BLOCKED';
      const color = u.cascade ? 'rgba(220, 38, 38, 0.65)' : stalled ? 'rgba(100, 116, 139, 0.5)' : u.pseudo ? 'rgba(2, 132, 199, 0.55)' : 'rgba(5, 150, 105, 0.72)';
      drawArrow(ctx, from.x, from.y + 19, to.x, to.y - to.h / 2 - 2, color, stalled || u.pseudo);
      if (!stalled) {
        // 未停滞连线按各自相位偏移插值计算流光点坐标并绘制小圆点，体现用户流活跃映射
        const p = (flowPhaseBase + userNodes.indexOf(u) * 0.11) % 1;
        const px = from.x + (to.x - from.x) * p;
        const py = (from.y + 19) + ((to.y - to.h / 2 - 2) - (from.y + 19)) * p;
        ctx.fillStyle = u.pseudo ? '#0284C7' : '#059669';
        ctx.beginPath();
        ctx.arc(px, py, 2.4, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    for (const s of kses) {
      const from = ksePos.get(s.kseId);
      if (!from) continue;
      const x1 = from.x;
      const y1 = from.y + from.h / 2;
      // 若 KSE 已绑定到合法虚拟 CPU 核，画 KSE->CPU 连线（RUNNING 实线亮绿带流光，非运行态灰虚线）
      if (s.cpuId >= 0 && s.cpuId < cpuPos.length) {
        const target = cpuPos[s.cpuId]!;
        const active = s.state === 'RUNNING';
        drawArrow(ctx, x1, y1, target.x, yCTop - 2, active ? 'rgba(5, 150, 105, 0.78)' : 'rgba(100, 116, 139, 0.45)', !active);
        if (active) {
          // 仅当 KSE 正处于 RUNNING 时在其到 CPU 的连线上绘制流动光点，相位与 KSE 编号错开避免重叠
          const p = (flowPhaseBase * 1.3 + s.kseId * 0.19) % 1;
          ctx.fillStyle = '#059669';
          ctx.beginPath();
          ctx.arc(x1 + (target.x - x1) * p, y1 + (yCTop - 2 - y1) * p, 2.6, 0, Math.PI * 2);
          ctx.fill();
        }
      } else {
        // 未占用 CPU 的 KSE 向下画一小段灰色竖虚线，末端以空心圆收尾表示处于待调度状态
        ctx.save();
        ctx.strokeStyle = 'rgba(100, 116, 139, 0.45)';
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x1, yCTop - 8);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.strokeStyle = '#64748B';
        ctx.beginPath();
        ctx.arc(x1, yCTop - 8, 3, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    }

    // 用户节点框
    for (const u of userNodes) {
      const p = userCenters.get(u.key)!;
      const x = p.x - userBoxW / 2;
      const y = p.y - 19;
      roundRectPath(ctx, x, y, userBoxW, 38, 6);
      // 用户节点底色按状态区分：连带停滞浅红、自身阻塞浅灰、正常或伪投影用淡绿/淡蓝
      if (u.cascade) {
        ctx.fillStyle = '#FEE2E2';
      } else if (u.state === 'BLOCKED') {
        ctx.fillStyle = '#E2E8F0';
      } else {
        ctx.fillStyle = u.pseudo ? '#E0F2FE' : '#DCFCE7';
      }
      ctx.fill();
      // 用户节点描边样式：发起者亮蓝粗实线、连带停滞红边、KLT 伪投影用蓝色虚线框
      ctx.strokeStyle = u.isInitiator ? '#0284C7' : u.cascade ? '#DC2626' : u.pseudo ? '#0284C7' : '#10B981';
      ctx.lineWidth = u.isInitiator ? 2 : 1.2;
      ctx.setLineDash(u.pseudo ? [4, 3] : []);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = '#0F172A';
      // 框内绘制节点编号与截断后的状态简述；窄框自动缩小字号，发起者额外在框上方标注“发起者”
      ctx.font = `${u.isInitiator ? '700' : '600'} ${userBoxW < 62 ? 9 : 10}px Consolas, "Microsoft YaHei", monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(u.label, p.x, y + 12);
      ctx.fillStyle = u.cascade ? '#B91C1C' : '#475569';
      ctx.font = '9px "Microsoft YaHei", sans-serif';
      ctx.fillText(u.sub.slice(0, 10), p.x, y + 27);
      if (u.isInitiator) {
        ctx.fillStyle = '#0284C7';
        ctx.font = '8.5px "Microsoft YaHei", sans-serif';
        ctx.fillText('发起者', p.x, y - 5);
      }
    }

    // KSE/LWP 节点框
    for (const s of kses) {
      const box = ksePos.get(s.kseId)!;
      const x = box.x - box.w / 2;
      const y = yKTop;
      roundRectPath(ctx, x, y, box.w, box.h, 6);
      // KSE 框填色与描边随状态切换（阻塞浅灰、运行淡绿、其它淡蓝），发起者宿主描边加粗高亮
      ctx.fillStyle = s.state === 'BLOCKED'
        ? '#E2E8F0'
        : s.state === 'RUNNING' ? '#D1FAE5' : '#DBEAFE';
      ctx.fill();
      ctx.strokeStyle = s.kseId === this.initiatorKseId && this.ioTriggered ? '#0284C7' : s.state === 'BLOCKED' ? '#94A3B8' : s.state === 'RUNNING' ? '#059669' : '#2563EB';
      ctx.lineWidth = s.kseId === this.initiatorKseId ? 2 : 1.4;
      ctx.stroke();

      // 查询该内核实体对应的内核栈内存块，读取真实占用的物理页片数
      const stackBlock = s.kernelStackBlockId > 0 ? this.labKernel.memory.getBlock(s.kernelStackBlockId) : undefined;
      const stackPages = stackBlock ? stackBlock.pfns.length : 0;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#0F172A';
      ctx.font = '600 10.5px Consolas, "Microsoft YaHei", monospace';
      const kindTag = s.model === 'LWP' ? 'LWP' : s.model === 'PROCESS_MAIN' ? '宿主' : s.model;
      ctx.fillText(`${kindTag} KSE#${s.kseId}`, box.x, y + 12);
      // 第二行显示内核栈片数与 kernelDebtTicks（欠账大于 0 时亮蓝提示），第三行显示状态与阻塞原因
      ctx.fillStyle = s.kernelDebtTicks > 0 ? '#0284C7' : '#334155';
      ctx.font = '9.5px "Microsoft YaHei", sans-serif';
      ctx.fillText(`栈${stackPages}片 · debt:${s.kernelDebtTicks}`, box.x, y + 26);
      ctx.fillStyle = s.state === 'BLOCKED' ? '#475569' : '#334155';
      ctx.font = '9px "Microsoft YaHei", sans-serif';
      ctx.fillText(`${s.state}${s.state === 'BLOCKED' && s.blockReason ? '·' + s.blockReason : ''}`.slice(0, 19), box.x, y + 40);
    }

    // CPU 核框
    for (let i = 0; i < cpuPos.length; i += 1) {
      const p = cpuPos[i]!;
      // 查找当前正在第 i 号虚拟核上运行的 KSE：有占用画琥珀色亮框并显示占用者信息，无占用显示空闲
      const running = this.labKernel.threads.allKses().find((k) => k.cpuId === i && k.state === 'RUNNING');
      const x = p.x - p.w / 2;
      roundRectPath(ctx, x, yCTop, p.w, p.h, 6);
      ctx.fillStyle = running ? '#FEF3C7' : '#FFFFFF';
      ctx.fill();
      ctx.strokeStyle = running ? '#D97706' : '#CBD5E1';
      ctx.lineWidth = 1.3;
      ctx.stroke();
      ctx.fillStyle = running ? '#92400E' : '#475569';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '600 11px "Microsoft YaHei", Consolas, sans-serif';
      // CPU 框首行显示核编号与占用 KSE 编号（或空闲），第二行显示占用者的线程模型与 PID
      ctx.fillText(running ? `核${i} · KSE#${running.kseId}` : `虚拟核${i} · 空闲`, p.x, yCTop + 13);
      ctx.font = '9.5px "Microsoft YaHei", sans-serif';
      ctx.fillStyle = running ? '#78350F' : '#64748B';
      ctx.fillText(running ? `${running.model} / PID ${running.pid}` : 'CPU IDLE', p.x, yCTop + 27);
    }

    void cascadeNow;
  }

  // 七类真实负载画像采样：在独立 8 核 G4 内核（seed=7、关闭后台守护）中运行真实模板 2000 tick 后读取画像
  private async sampleWorkloads(): Promise<void> {
    // 防重入：已有采样在跑则直接忽略，避免并发写同一批表格单元格
    if (this.workloadSampling) return;
    this.workloadSampling = true;
    this.workloadSampledOnce = true;
    // 禁用两个重采样按钮、更新采样状态提示并异步让出主线程，确保浏览器先绘制“采样中…”再进入重计算
    mustEl<HTMLButtonElement>('btn-lab-resample').disabled = true;
    mustEl<HTMLButtonElement>('btn-workload-resample').disabled = true;
    setText(mustEl('workload-status'), '采样中…（7 类真实模板 × 2000 tick）');
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));

    try {
      // 新建独立负载采样内核，依次为 7 类负载分配 PID 6101~6107、加载各自真实模板并创建纯载体宿主进程
      const k = new Kernel({ rootSeed: 7, cpuCount: 8, policyGroup: 'G4_OURS', backgroundDaemons: false });
      WORKLOAD_SPECS.forEach((spec, idx) => {
        const pid = 6101 + idx;
        const fn = `wl_sample_${spec.kind.toLowerCase()}`;
        k.loadScript(fn, getWorkloadTemplate(spec.kind));
        k.createProcess(`${spec.kind}_proc`, pid, spec.priority, {
          role: spec.kind === 'DAEMON' ? 'DAEMON' : 'APP',
          workloadKind: spec.kind,
          pureCarrier: true,
          skipUserStackOnMain: true,
          mainScriptFunc: 'host_idle_loop',
        });
        const host = k.threads.byPid(pid)[0]?.kseId ?? -1;
        // 按该负载指定的实现模型创建工作流：KLT 直接建内核线程，ULT 全绑宿主，LWP 建 lwpN 载体后轮询绑定 UCB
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
        // KLT/LWP 在工作线程/载体建好后终止纯占位空转宿主主 KSE，避免 activeKseCount 分母被纯睡眠线程稀释（与 02 采样口径一致）；ULT 依赖宿主载体故保留。
        if (spec.model !== 'ULT' && host > 0) {
          k.terminateKse(host);
        }
      });
      // 步进前再让出一次主线程，随后推进 2000 tick 让画像统计稳定并保存采样内核引用
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      k.step(2000);
      this.workloadKernel = k;

      // 逐个进程从策略画像与内存账本提取实测数据并回填到负载矩阵对应行
      WORKLOAD_SPECS.forEach((spec, idx) => {
        const pid = 6101 + idx;
        const profile = k.policy.getBehaviorProfileForPid(pid);
        const estimate = k.policy.getEstimateForPid(pid);
        const bt = k.policy.getBehaviorTagForPid(pid);
        const pcb = k.processes.get(pid);
        // 遍历全部内存块，把仍归属该进程且未释放的块所包含的 PFN 加入 Set 去重，得到真实持有物理页片数
        const pfns = new Set<number>();
        for (const b of k.memory.getAllBlocks()) {
          if (b.ownerPidForMapping === pid && !b.freed) {
            for (const pfn of b.pfns) pfns.add(pfn);
          }
        }
        // 回填代表进程与流数量、磁盘/网络阻塞千分比双格式文本、平均 burst、持有页片数与寿命标签推断
        setText(mustEl(`wl-${spec.kind}-rep`), `PID ${pid} ${pcb?.programName ?? spec.kind}_proc · ${spec.threads} ${spec.model === 'ULT' ? 'UCB' : spec.model === 'LWP' ? 'UCB' : 'KLT'}`);
        setText(mustEl(`wl-${spec.kind}-disk`), profile ? permilleDual(profile.diskIoBlockedPermille) : '—');
        setText(mustEl(`wl-${spec.kind}-net`), profile ? permilleDual(profile.netBlockedPermille) : '—');
        setText(mustEl(`wl-${spec.kind}-burst`), profile ? `${profile.avgCpuBurstTicks.toFixed(1)} tick` : '—');
        setText(mustEl(`wl-${spec.kind}-pages`), String(pfns.size));
        const btLabel = BEHAVIOR_TAG_TEXT[bt] ?? bt ?? 'UNKNOWN';
        setText(mustEl(`wl-${spec.kind}-life`), `${btLabel} → ${estimate?.lifeClass ?? 'UNKNOWN'}`);
        const row = mustEl(`wl-row-${spec.kind}`);
        // 把原始千分比数值同步写入行 dataset，方便自动化测试无需解析显示文本即可断言
        row.dataset.diskPermille = String(profile?.diskIoBlockedPermille ?? 0);
        row.dataset.netPermille = String(profile?.netBlockedPermille ?? 0);
      });
      setText(mustEl('workload-status'), '采样完成：tick=2000（真实画像）');
    } catch (error) {
      // 采样抛错时更新状态提示并弹出警告 Toast，保留实验室其它功能继续运行
      setText(mustEl('workload-status'), '采样失败，请重试');
      showGlobalToast(`负载采样异常：${error instanceof Error ? error.message : String(error)}`, 'warning');
    } finally {
      // 无论采样成功或失败都清除采样锁并恢复两个重采样按钮可点击
      this.workloadSampling = false;
      mustEl<HTMLButtonElement>('btn-lab-resample').disabled = false;
      mustEl<HTMLButtonElement>('btn-workload-resample').disabled = false;
    }
  }

  // 返回当前实验室内核实例（供 window.__simosApp.getLabKernel 调试接口读取）
  getLabKernel(): Kernel {
    return this.labKernel;
  }

  // 帧循环回调：非激活视图直接跳过；按 60 tick/s 把帧间隔折算成步进欠账（单帧最多推进 20 tick 防螺旋卡顿）
  renderFrame(_ts: number, deltaMs: number, active: boolean): void {
    if (!active) return;
    this.frameNo += 1;
    if (this.labRunning) {
      // 单帧间隔截断在 [0,100]ms 内，换算成 60 tick/s 的欠账累加，扣除实际步进部分并留余数给下一帧
      this.labTickDebt += (Math.min(100, Math.max(0, deltaMs)) * 60) / 1000;
      let steps = Math.floor(this.labTickDebt);
      if (steps > 20) steps = 20;
      if (steps >= 1) {
        this.labTickDebt = Math.max(0, this.labTickDebt - steps);
        this.labKernel.step(steps);
      }
    }
    // 三个面板按各自节流间隔刷新：指标文本 120ms、三层图画布 33ms（约 30fps）、成本表 200ms
    const nowMs = _ts;
    if (nowMs - this.lastLabMetricsTs >= 120) {
      this.lastLabMetricsTs = nowMs;
      this.renderLabMetrics();
    }
    if (nowMs - this.lastGraphDrawTs >= 33) {
      this.lastGraphDrawTs = nowMs;
      this.drawGraph();
    }
    if (nowMs - this.lastCostUiTs >= 200) {
      this.lastCostUiTs = nowMs;
      this.updateCostTable();
    }
    void this.workloadKernel;
  }
}
