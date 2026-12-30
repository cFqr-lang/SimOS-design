import { Kernel } from '../../../01_组长_架构与内核/src/core/kernel';
import { UI_POLICY_GROUP_IDS, getPolicyPreset } from '../../../03_成员_内存管理与寿命策略/src/core/policy';
import type { BlockRecord, ZoneConfig } from '../../../01_组长_架构与内核/src/core/types';
import { SCENARIO_IDS } from '../world/scenario_types';
import type { ScenarioId } from '../world/scenario_types';
import { getScenarioName } from '../world/scenarios';
import { SITE_S4_FAST, SITE_S4_SLOW, SITE_S6_BIZ } from '../world/templates';
import type { ContextDebugInfo } from '../../../03_成员_内存管理与寿命策略/src/core/policy/engine';
import {
  BEHAVIOR_TAG_TEXT, LIFE_CLASS_TEXT, REASON_EXPLAIN, STATE_TEXT,
  blockReasonText, buildCsv, el, mustEl, permilleDual, permilleToPercent,
  saveTextContent, setText, setWidthPercent, showGlobalToast,
} from './native_api';
import type { SaveOutcome } from './native_api';
import {
  CellEffect, CompactFlow, INFRA_PAGE_COLORS, PAGE_CAT, RenderLike, ShareBarRenderer,
  drawMatrix, getMatrixGeometry, pfnAtCanvasPoint, prepareSquareCanvas,
} from './matrixCanvas';
import type { MatrixColorMode } from './matrixCanvas';
import {
  CUSTOM_SCRIPT_OPTIONS, estimateStackFrames,
  spawnCustomThreads, spawnScenarioMatchedThreads,
  type CustomThreadModel,
} from './custom_thread_spawn';

// 视图一精简工作台骨架：单行主控条 + 紧凑状态/份额条 + 宽松三栏工作区；
// 二级参数配置与在线激励/快进收纳到模态弹窗中，右侧决策流与寿命推断采用标签页切换避免拥挤。
export const VIEW1_HTML = `
  <div class="config-bar panel-thin" id="v1-config-bar">
    <span id="v1-cfg-summary" class="cfg-summary-pill mono" title="当前仿真配置">S1 · G4_OURS · K=3 · RR · 8核 · seed=42</span>
    <select id="v1-quick-scenario" data-testid="v1-quick-scenario" class="quick-scenario-select" aria-label="切换仿真场景" title="快速切换仿真场景（切换后自动重置并加载对应进程/线程）"></select>
    <button id="btn-open-v1-settings" type="button" class="primary">⚙ 参数设置</button>
    <button id="btn-reset-load" data-testid="btn-reset-load">↻ 复位</button>
    <span class="toolbar-sep"></span>
    <button id="btn-run-pause" data-testid="btn-run-pause" class="primary">▶ 开始</button>
    <button id="btn-step-10" data-testid="btn-step-10">⏭ 单步 10</button>
    <button id="btn-open-v1-actions" type="button">⚡ 快进与激励 <span id="v1-speed-badge" class="badge-mini">1x</span></button>
    <span id="ff-progress-track" class="ff-progress-inline" hidden>
      <span class="bar-track" style="display:inline-block"><div id="ff-progress-bar" class="bar-fill fill-accent"></div></span>
      <span id="ff-progress-text" class="muted" style="font-size:11px"></span>
    </span>
    <span id="cfg-toast" class="cfg-toast" role="status"></span>
    <span class="clock-chip">tick: <strong id="v1-tick" data-testid="v1-tick">0</strong></span>
  </div>

  <section class="share-panel panel" aria-label="动态份额伸缩条">
    <div class="share-head">
      <span>动态内存份额条</span>
      <div class="share-head-right">
        <span id="share-check-badge" class="sum-badge">Σ=4096</span>
        <details class="reason-details">
          <summary>图例</summary>
          <div class="reason-popover share-popover">
            <div id="share-legend" class="share-legend"></div>
            <div id="share-projection" class="share-projection"></div>
          </div>
        </details>
      </div>
    </div>
    <div id="share-bar" class="share-bar" data-testid="share-bar"></div>
  </section>

  <div class="workbench-grid">
    <aside class="panel side-panel process-panel" aria-label="进程线程树">
      <div class="panel-header compact">
        <h2>进程 / 线程树</h2>
        <span id="proc-count-label" class="muted" style="font-size:11px"></span>
      </div>
      <div class="side-toolbar">
        <input id="proc-filter" data-testid="proc-filter" type="search" placeholder="过滤 PID / 程序名" aria-label="过滤进程" />
        <button id="btn-proc-expand-all" type="button" title="展开/折叠当前显示的进程">展开</button>
        <button id="btn-open-add-thread" data-testid="btn-open-add-thread" type="button" class="primary" title="新建用户进程并添加初始线程">+ 进程</button>
      </div>
      <div id="process-tree" class="process-tree" data-testid="process-tree"></div>
    </aside>

    <section class="panel matrix-panel" aria-label="物理页片染色矩阵">
      <div class="panel-header compact">
        <div class="matrix-header-left">
          <h2>64×64 物理页片矩阵</h2>
          <span id="matrix-mode-label" class="muted" style="font-size:11px">ZONES</span>
          <select id="matrix-color-mode" title="切换矩阵染色口径（仅改变显示颜色，不改变任何物理分配）" style="font-size:11px;padding:1px 4px;border-radius:4px">
            <option value="usage" selected>染色：业务寿命 vs 基础设施</option>
            <option value="zone">染色：仅按寿命区归属</option>
          </select>
        </div>
        <div class="matrix-header-right">
          <span id="matrix-zoom-label">缩放 1.0×</span>
          <button id="btn-matrix-reset-view" type="button" title="恢复 1x 无平移">复位</button>
          <details class="reason-details">
            <summary>图例</summary>
            <div class="reason-popover matrix-legend-popover">
              <div class="matrix-legend">
                <span class="legend-chip"><i class="swatch swatch-free"></i>FreePool 空闲</span>
                <span id="matrix-zone-legend" style="display:inline-flex;flex-wrap:wrap;gap:4px 9px"></span>
                <span class="legend-chip"><i class="swatch swatch-stack"></i>内核栈斜线</span>
                <span class="legend-chip"><i class="swatch swatch-dma"></i>DMA 红点</span>
                <span class="legend-chip"><i class="swatch swatch-shared"></i>共享页框</span>
                <div id="matrix-legend-note" class="muted" style="font-size:11px;line-height:1.5;flex-basis:100%"></div>
                <span class="muted">滚轮缩放 · 拖拽平移 · 双击复位 · 点击查看页片详情</span>
              </div>
            </div>
          </details>
        </div>
      </div>
      <div id="matrix-stage" class="matrix-stage">
        <canvas id="memory-matrix" data-testid="memory-matrix" width="600" height="600" tabindex="0" aria-label="4096 物理页片矩阵" data-hover-pfn=""></canvas>
        <div id="matrix-tooltip" class="matrix-tooltip" role="tooltip" hidden>
          <div class="tt-title" id="tt-title">PFN</div>
          <div class="tt-row"><span>所属区 / 模式</span><span id="tt-zone"></span></div>
          <div class="tt-row"><span>owner / 共享标记</span><span id="tt-owner"></span></div>
          <div class="tt-row"><span>slotSize 尺寸档</span><span id="tt-slot"></span></div>
          <div class="tt-row"><span>liveSlots / totalSlots</span><span id="tt-live"></span></div>
          <div class="tt-row"><span>pageLifeClass</span><span id="tt-life"></span></div>
          <div class="tt-row"><span>页用途分类</span><span id="tt-usage"></span></div>
          <div class="tt-row"><span>fillPermille 占用率</span><span id="tt-fill"></span></div>
        </div>
      </div>
    </section>

    <aside class="panel side-panel insight-panel" aria-label="内核洞察">
      <div class="subtab-bar">
        <button id="tab-v1-decisions" type="button" class="subtab-btn active">① 主观决策流</button>
        <button id="tab-v1-life" type="button" class="subtab-btn">② 生命周期推断</button>
      </div>

      <div id="v1-pane-decisions" class="insight-block decision-block">
        <div class="panel-header compact">
          <span class="muted" style="font-size:11px">最近内核分配原因与去向</span>
          <details class="reason-details" id="reason-details">
            <summary>reasonCode 说明</summary>
            <div class="reason-popover" id="reason-popover"></div>
          </details>
        </div>
        <div id="decision-list" class="decision-list" data-testid="decision-list"></div>
      </div>

      <div id="v1-pane-life" class="insight-block life-block" hidden>
        <div class="panel-header compact">
          <span class="muted" style="font-size:11px">在线寿命画像推断</span>
          <span id="life-sample-total" class="muted" style="font-size:10.5px"></span>
        </div>
        <div class="life-controls">
          <select id="life-context-select" data-testid="life-context-select" aria-label="选择推断上下文"></select>
          <div class="life-quick">
            <button type="button" id="btn-life-latest">最新活跃</button>
            <button type="button" id="btn-life-s4-fast">S4 快站点</button>
            <button type="button" id="btn-life-s4-slow">S4 慢站点</button>
            <button type="button" id="btn-life-s6-biz">S6 biz_buf@N0</button>
          </div>
        </div>
        <div class="life-body" id="life-panel">
          <div id="life-active-site" class="mono life-site">—</div>
          <div class="badge-row">
            <span id="life-behavior-badge" class="tag-badge">行为标签: —</span>
            <span id="life-class-badge" class="life-badge life-UNKNOWN">UNKNOWN</span>
          </div>
          <div class="kv-grid">
            <div class="kv-item"><span>磁盘阻塞占比</span><strong id="life-disk">0.0% (0‰)</strong></div>
            <div class="kv-item"><span>网络阻塞占比</span><strong id="life-net">0.0% (0‰)</strong></div>
            <div class="kv-item"><span>累计已释放次数</span><strong id="life-closed">0</strong></div>
            <div class="kv-item"><span>有效样本 / 置信度</span><strong id="life-eff">0 / 0%</strong></div>
          </div>
          <div class="prob-row">
            <div class="prob-label"><span>快寿命概率 pFast</span><strong id="life-p-fast-text">0.0%</strong></div>
            <div class="bar-track"><div id="life-p-fast-bar" class="bar-fill fill-fast"></div></div>
          </div>
          <div class="prob-row">
            <div class="prob-label"><span>普通寿命概率 pNormal</span><strong id="life-p-normal-text">0.0%</strong></div>
            <div class="bar-track"><div id="life-p-normal-bar" class="bar-fill fill-normal"></div></div>
          </div>
          <div class="prob-row">
            <div class="prob-label"><span>慢寿命概率 pSlow</span><strong id="life-p-slow-text">0.0%</strong></div>
            <div class="bar-track"><div id="life-p-slow-bar" class="bar-fill fill-slow"></div></div>
          </div>
          <div class="prob-row">
            <div class="prob-label"><span>滑窗样本数 windowSamples / 32</span><strong id="life-window-text">0 / 32</strong></div>
            <div class="bar-track"><div id="life-window-bar" class="bar-fill fill-accent"></div></div>
          </div>
        </div>
      </div>
    </aside>
  </div>

  <section class="metrics-strip panel-thin" id="v1-metrics-strip" aria-label="全局指标条">
    <div class="metric-chip">FreePool<strong id="m-freepool">4096 / 4096</strong></div>
    <div class="metric-chip">准入率<strong id="m-admission">100.0%</strong></div>
    <div class="metric-chip">释放块<strong id="m-freed">0</strong></div>
    <div class="metric-chip">半满页比<strong id="m-retained">0.0%</strong></div>
    <div class="metric-chip">OOM<strong id="m-oom">0</strong></div>
    <span id="abnormal-lock-badge" data-testid="abnormal-lock-badge" class="alarm-badge" hidden>持锁异常退出: 0</span>
    <div id="v1-cpu-lamps" class="cpu-lamps" aria-label="CPU 核状态指示灯"></div>
  </section>

  <!-- 弹窗 1：仿真核心参数设置 -->
  <div id="v1-settings-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="v1-settings-title" hidden>
    <div class="modal-card settings-modal-card">
      <div class="modal-header">
        <h3 id="v1-settings-title">仿真参数设置</h3>
        <button id="btn-close-v1-settings" class="modal-close" type="button" aria-label="关闭设置">×</button>
      </div>
      <div class="modal-body">
        <div class="settings-grid">
          <label class="settings-field">
            <span>仿真场景</span>
            <select id="cfg-scenario" data-testid="cfg-scenario" aria-label="仿真场景"></select>
          </label>
          <label class="settings-field">
            <span>随机种子</span>
            <input id="cfg-seed" data-testid="cfg-seed" type="number" min="0" step="1" value="42" aria-label="随机种子" />
          </label>
          <label class="settings-field">
            <span>内存分配策略</span>
            <select id="cfg-policy" data-testid="cfg-policy" aria-label="策略组"></select>
          </label>
          <label class="settings-field">
            <span>CPU 调度算法</span>
            <select id="cfg-sched" data-testid="cfg-sched" aria-label="调度算法">
              <option value="RR">RR 时间片轮转</option>
              <option value="PRIORITY">PRIORITY 优先级</option>
            </select>
          </label>
          <label class="settings-field">
            <span>虚拟 CPU 核数</span>
            <select id="cfg-cpu" data-testid="cfg-cpu" aria-label="虚拟 CPU 核数">
              <option value="1">1 核</option>
              <option value="2">2 核</option>
              <option value="4">4 核</option>
              <option value="8" selected>8 核</option>
            </select>
          </label>
          <label class="settings-field">
            <span>寿命区数 K</span>
            <select id="cfg-k" data-testid="cfg-k" aria-label="寿命区数 K">
              <option value="3" selected>3 区</option>
              <option value="2">2 区</option>
              <option value="5">5 区</option>
            </select>
          </label>
        </div>
        <p class="card-footnote" style="padding:10px 0 0">修改任意选项会立即按新参数复位并重新装载场景，也可点击下方“完成”返回工作台。</p>
        <div class="modal-footer-actions">
          <button id="btn-done-v1-settings" type="button" class="primary">完成</button>
        </div>
      </div>
    </div>
  </div>

  <!-- 弹窗 2：倍速、预跑快进与在线激励注入 -->
  <div id="v1-actions-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="v1-actions-title" hidden>
    <div class="modal-card settings-modal-card">
      <div class="modal-header">
        <h3 id="v1-actions-title">运行倍速、预跑快进与在线激励</h3>
        <button id="btn-close-v1-actions" class="modal-close" type="button" aria-label="关闭控制弹窗">×</button>
      </div>
      <div class="modal-body">
        <div class="settings-section">
          <div class="settings-section-title">运行倍速与内存整理</div>
          <div class="control-row">
            <div class="speed-group" role="group" aria-label="倍速选择">
              <span class="muted" style="padding:0 4px">倍速</span>
              <button id="speed-05" data-testid="speed-05" data-speed="0.5">0.5x</button>
              <button id="speed-1" data-testid="speed-1" data-speed="1" class="speed-active">1x</button>
              <button id="speed-2" data-testid="speed-2" data-speed="2">2x</button>
              <button id="speed-5" data-testid="speed-5" data-speed="5">5x</button>
            </div>
            <button id="btn-manual-compact" data-testid="btn-manual-compact">🧹 手动半满页合并腾空</button>
          </div>
        </div>

        <div class="settings-section">
          <div class="settings-section-title">异步预跑快进</div>
          <div class="control-row">
            <div class="ff-group">
              <input id="ff-target-input" data-testid="ff-target-input" type="number" min="0" step="100" value="5000" aria-label="预跑快进目标 tick" />
              <button id="btn-fast-forward" data-testid="btn-fast-forward" class="primary">⏩ 快进到 tick</button>
              <button id="btn-ff-4950" type="button" title="S6 第一次相位切换 5000 前夕">4950</button>
              <button id="btn-ff-7900" type="button" title="S6 首轮默认预跑目标 7900">7900</button>
            </div>
          </div>
        </div>

        <div class="settings-section">
          <div class="settings-section-title">在线负载调节与动态激励注入</div>
          <div class="settings-sliders">
            <label class="slider-control">外部任务到达速率
              <input id="slider-arrival-rate" data-testid="slider-arrival-rate" type="range" min="200" max="3000" step="100" value="1000" />
              <strong id="arrival-rate-label">1.0x</strong>
            </label>
            <label class="slider-control" title="默认 1000‰ 不额外缩放；调节后激活在线寿命比例注入">负载寿命比例（调后激活）
              <input id="slider-life-ratio" data-testid="slider-life-ratio" type="range" min="0" max="1000" step="50" value="1000" />
              <strong id="life-ratio-label">1000‰</strong>
            </label>
          </div>
          <div class="control-row" style="margin-top:8px">
            <button id="btn-inject-burst" data-testid="btn-inject-burst">⚡ 注入短寿洪峰</button>
            <button id="btn-inject-unknown" data-testid="btn-inject-unknown">🆕 注入未知新程序</button>
            <button id="btn-inject-disk" data-testid="btn-inject-disk">💾 触发磁盘高负载</button>
            <button id="btn-selfcheck" data-testid="btn-selfcheck" class="accent-strong">🧪 一致性自检</button>
          </div>
          <div id="v1-inline-toast" class="inline-toast" role="status" style="margin-top:8px;margin-left:0"></div>
        </div>
      </div>
    </div>
  </div>

  <!-- 视图一自定义添加线程弹窗 -->
  <div id="add-thread-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="add-thread-title" hidden>
    <div class="modal-card settings-modal-card">
      <div class="modal-header">
        <h3 id="add-thread-title">自定义添加线程</h3>
        <button id="btn-close-add-thread" class="modal-close" type="button" aria-label="关闭添加线程弹窗">×</button>
      </div>
      <div class="modal-body">
        <div class="settings-grid">
          <label class="settings-field">
            <span>目标进程</span>
            <select id="add-thread-pid" data-testid="add-thread-pid" aria-label="目标进程"></select>
          </label>
          <label class="settings-field" id="add-thread-proc-name-field" hidden>
            <span>新建进程名</span>
            <input id="add-thread-proc-name" type="text" value="CustomUserApp" placeholder="输入新进程名" aria-label="新建进程名" />
          </label>
          <label class="settings-field">
            <span>线程模型</span>
            <select id="add-thread-model" data-testid="add-thread-model" aria-label="线程模型">
              <option value="KLT">KLT（内核级线程 · 独立调度）</option>
              <option value="ULT">ULT（用户级线程 · 绑定载体）</option>
              <option value="LWP">LWP（轻进程载体 KSE）</option>
              <option value="FIBER">FIBER（纤程 · 零物理栈片）</option>
              <option value="KTHREAD">KTHREAD（内核线程 · 仅内核栈）</option>
            </select>
          </label>
          <label class="settings-field">
            <span>添加数量（1 ~ 64）</span>
            <input id="add-thread-count" data-testid="add-thread-count" type="number" min="1" max="64" step="1" value="2" aria-label="添加线程数量" />
          </label>
          <label class="settings-field" id="add-thread-carrier-field" hidden>
            <span>绑定载体 KSE（仅 ULT/FIBER）</span>
            <select id="add-thread-carrier" data-testid="add-thread-carrier" aria-label="绑定载体 KSE"></select>
          </label>
          <label class="settings-field">
            <span>执行脚本 / 负载行为</span>
            <select id="add-thread-script" data-testid="add-thread-script" aria-label="执行脚本">
              ${CUSTOM_SCRIPT_OPTIONS.map((o) => `<option value="${o.func}">${o.label}</option>`).join('')}
            </select>
          </label>
        </div>
        <div id="add-thread-hint" class="settings-rule-note" style="margin-top:10px"></div>
        <div class="modal-footer-actions">
          <button id="btn-cancel-add-thread" type="button">取消</button>
          <button id="btn-submit-add-thread" data-testid="btn-submit-add-thread" type="button" class="primary">确认添加</button>
        </div>
      </div>
    </div>
  </div>
`;

// 进程树中单个进程分组节点的 DOM 引用与签名缓存，用于增量复用节点避免闪烁。
interface ProcGroupRefs {
  details: HTMLDetailsElement;
  pidText: HTMLElement;
  nameText: HTMLElement;
  stateText: HTMLElement;
  addBtn: HTMLButtonElement;
  delProcBtn: HTMLButtonElement;
  metaText: HTMLElement;
  body: HTMLDivElement;
  lastSig: string;
}

// 倍速按钮允许的档位映射与 1x 基准速率（每秒推进 60 个 tick）。
const SPEED_LABEL: Record<number, string> = { 0.5: '0.5x', 1: '1x', 2: '2x', 5: '5x' };
const BASE_TICKS_PER_SEC = 60;

// 安全解析整数输入：非法输入回退默认值，负数或小于下限的值夹到下限 min。
function parseIntSafe(value: string, fallback: number, min = 0): number {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? Math.max(min, n) : fallback;
}

// 寿命区数 K 仅允许 2、3、5，其它值统一回退默认 3。
function parseK(value: string): 2 | 3 | 5 {
  const n = Number.parseInt(value, 10);
  return n === 2 || n === 5 ? n : 3;
}

// 视图一全景仿真工作台：持有主内核实例，协调矩阵画布、份额条、进程树与寿命推断面板。
export class WorkbenchView {
  // 主仿真内核与运行/倍速状态（默认暂停，等待用户点击“▶ 开始”后再推进）。
  kernel: Kernel;
  isRunning = false;
  speed = 1;

  // 最近一次只读快照与帧计时缓存，避免每个动画帧都全量刷新低频面板。
  private currentSnap: ReturnType<Kernel['snapshot']> | null = null;
  private frameNo = 0;
  private lastFrameTs = 0;
  private lastSnapshotTs = -10000;
  private lastTreeTs = -10000;
  private lastShareSig = '';
  // 时间步积累器：把不稳定的帧间隔折算成整数 tick 推进量。
  private tickDebt = 0;
  // 矩阵画布 CSS 边长、缩放倍数、平移偏移与悬停 PFN 状态。
  private matrixCssSize = 480;
  // 默认采用“业务寿命 vs 基础设施”细分口径，避免固定落普通区的基础设施页掩盖业务分区效果（纯展示层，不改内核归属）。
  private matrixColorMode: MatrixColorMode = 'usage';
  private pageCatCache: { snap: unknown; arr: Uint8Array } | null = null;
  private scale = 1;
  private panX = 0;
  private panY = 0;
  private hoverPfn = -1;
  private lastHoverMx = 0;
  private lastHoverMy = 0;
  // 当前详情弹窗打开的 PFN（-1 表示未打开）与弹窗低频刷新计数器。
  private openModalPfn = -1;
  private modalRefreshCounter = 0;

  // 拖拽平移状态：区分点击与拖动（位移超过 4px 才算拖动）。
  private dragging = false;
  private dragMoved = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private panStartX = 0;
  private panStartY = 0;

  // 画布动效队列、上一帧分区索引以及 blockId -> PFN 缓存（释放事件后块已删仍能定位格子）。
  private effects: CellEffect[] = [];
  private flows: CompactFlow[] = [];
  private prevZoneIndex: Uint8Array | null = null;
  private prevMovedSlots = 0;
  private blockCache = new Map<number, number[]>();
  // 弱引用集合记录已消费的最近事件对象，防止跨帧重复播放动效。
  private consumedEvents = new WeakSet<object>();

  // 进程树缓存、底部极窄 CPU 核小灯节点缓存，以及寿命上下文下拉框签名缓存。
  private procGroups = new Map<number, ProcGroupRefs>();
  private cpuLampNodes = new Map<number, HTMLSpanElement>();
  private selectedLifeSite = '__latest__';
  private lifeOptionSig = '';
  private decisionListSig = '';
  private lifeZoneLegendSig = '';
  // 局部提示条定时器与快进任务互斥标志。
  private cfgToastTimer: number | undefined;
  private inlineToastTimer: number | undefined;
  private ffInProgress = false;

  private readonly matrixCanvas: HTMLCanvasElement;
  private readonly matrixStage: HTMLElement;
  private readonly shareRenderer: ShareBarRenderer;

  // 构造工作台：挂载模板、创建默认主内核、初始化各子组件、绑定事件并首帧渲染。
  constructor(readonly root: HTMLElement) {
    // 一次性写入静态 HTML 骨架，后续只局部更新子节点。
    root.innerHTML = VIEW1_HTML;
    // 创建默认配置的主内核：S1 场景、G4_OURS 策略、K=3、8 核、RR 调度、种子 42。
    this.kernel = new Kernel({
      rootSeed: 42,
      cpuCount: 8,
      scenarioId: 'S1',
      policyGroup: 'G4_OURS',
      kConfig: 3,
      schedulerAlgorithm: 'RR',
    });
    spawnScenarioMatchedThreads(this.kernel, 'S1', 'initial');
    // 缓存矩阵画布与外层容器引用，并绑定份额条四个 DOM 挂载点。
    this.matrixCanvas = mustEl<HTMLCanvasElement>('memory-matrix');
    this.matrixStage = mustEl('matrix-stage');
    this.shareRenderer = new ShareBarRenderer(
      mustEl('share-bar'),
      mustEl('share-legend'),
      mustEl('share-projection'),
      mustEl('share-check-badge'),
    );

    // 依次填充下拉框选项、reasonCode 图例、按钮/滑块事件与画布鼠标事件。
    this.populateStaticSelects();
    this.renderReasonLegend();
    this.bindControls();
    this.bindMatrixEvents();

    // 监听矩阵容器尺寸变化自动重算正方形画布，并立即同步一次初始尺寸。
    const resizeObserver = new ResizeObserver(() => this.resizeMatrixCanvas());
    resizeObserver.observe(this.matrixStage);
    this.resizeMatrixCanvas();

    // 底部自检按钮只派发全局自定义事件，由外壳 main.ts 统一承接执行，避免重复实现自检流程。
    mustEl<HTMLButtonElement>('btn-selfcheck').addEventListener('click', () => {
      window.dispatchEvent(new CustomEvent('simos-open-selfcheck'));
    });

    // 同步运行按钮初态、顶部配置摘要并立即拉取一次快照渲染首屏。
    this.updateRunButton();
    this.updateConfigSummary();
    this.refreshNow();
    // 预热块位置缓存，供后续 FREE 事件在块对象删除后反查原 PFN。
    for (const b of this.kernel.memory.getAllBlocks()) {
      if (!b.freed) this.blockCache.set(b.blockId, b.pfns.slice());
    }
  }

  // 填充场景与策略两个静态下拉框，默认选中 S1 与 G4_OURS。
  private populateStaticSelects(): void {
    const scenarioSelect = mustEl<HTMLSelectElement>('cfg-scenario');
    const quickScenarioSelect = mustEl<HTMLSelectElement>('v1-quick-scenario');
    for (const id of SCENARIO_IDS) {
      const rawName = getScenarioName(id);
      // 若场景名前缀重复包含 id（如 S1：...），剥离前缀避免显示成“S1 S1 ...”。
      const shortDesc = rawName.startsWith(id) ? rawName.slice(id.length).replace(/^[：:\s]+/, '') : rawName;
      const text = `${id} ${shortDesc || rawName}`;
      for (const sel of [scenarioSelect, quickScenarioSelect]) {
        const opt = el('option', '', text);
        opt.value = id;
        sel.appendChild(opt);
      }
    }
    scenarioSelect.value = 'S1';
    quickScenarioSelect.value = 'S1';

    // 策略下拉框选项展示短标签+组号，并为教学基线与先知参考附加辨识后缀，悬浮 title 展示完整说明。
    const policySelect = mustEl<HTMLSelectElement>('cfg-policy');
    for (const id of UI_POLICY_GROUP_IDS) {
      const preset = getPolicyPreset(id);
      let suffix = '';
      if (preset.groupId === 'C1_NF' || preset.groupId === 'C2_WF' || preset.groupId === 'C3_QF') {
        suffix = '（教学基线·不计入77局矩阵）';
      } else if (preset.groupId === 'G5_ORACLE') {
        suffix = '（离线先知参考）';
      }
      const opt = el('option', '', `${preset.shortLabel} · ${preset.groupId}${suffix}`);
      opt.value = preset.groupId;
      opt.title = `${preset.shortLabel} · ${preset.label} (${preset.groupId})`;
      policySelect.appendChild(opt);
    }
    policySelect.value = 'G4_OURS';
  }

  // 把分配决策原因码说明渲染到 reason-details 弹层中。
  private renderReasonLegend(): void {
    const host = mustEl('reason-popover');
    for (const item of REASON_EXPLAIN) {
      const row = el('div', 'reason-popover-item');
      row.appendChild(el('strong', '', item.code));
      row.appendChild(el('span', '', item.text));
      host.appendChild(row);
    }
  }

  // 读取当前场景 id，非法值回退 S1。
  private readScenarioId(): ScenarioId {
    const raw = mustEl<HTMLSelectElement>('cfg-scenario').value as ScenarioId;
    return SCENARIO_IDS.includes(raw) ? raw : 'S1';
  }

  private readConfigValues(): {
    scenarioId: ScenarioId;
    rootSeed: number;
    policyGroup: string;
    kConfig: 2 | 3 | 5;
    cpuCount: number;
    schedulerAlgorithm: 'RR' | 'PRIORITY';
  } {
    // 校验策略组必须在白名单内，否则回退 G4_OURS。
    const policyRaw = mustEl<HTMLSelectElement>('cfg-policy').value;
    const policyGroup = (UI_POLICY_GROUP_IDS as readonly string[]).includes(policyRaw) ? policyRaw : 'G4_OURS';
    const schedRaw = mustEl<HTMLSelectElement>('cfg-sched').value;
    return {
      scenarioId: this.readScenarioId(),
      rootSeed: parseIntSafe(mustEl<HTMLInputElement>('cfg-seed').value, 42, 0),
      policyGroup,
      kConfig: parseK(mustEl<HTMLSelectElement>('cfg-k').value),
      cpuCount: parseIntSafe(mustEl<HTMLSelectElement>('cfg-cpu').value, 8, 1),
      // 调度算法只接受 PRIORITY，其余输入一律按 RR 处理。
      schedulerAlgorithm: schedRaw === 'PRIORITY' ? 'PRIORITY' : 'RR',
    };
  }

  // 绑定工作台所有按钮、下拉框、滑块、进程树与弹窗控件的事件处理器。
  private bindControls(): void {
    // 配置变更统一入口：切换到 S6 场景时顺带把默认快进目标改为相位切换点 7900，再整体重载内核。
    const onConfigChange = (source: string): void => {
      if (source === 'scenario') {
        const sid = this.readScenarioId();
        if (sid === 'S6') mustEl<HTMLInputElement>('ff-target-input').value = '7900';
      }
      this.reloadFromConfig(`已按新配置重新加载（${source}）`);
    };
    // 六个配置控件 change 事件：变更后按新参数重新加载场景并复位仿真时钟。
    mustEl<HTMLSelectElement>('cfg-scenario').addEventListener('change', () => onConfigChange('scenario'));
    mustEl<HTMLSelectElement>('v1-quick-scenario').addEventListener('change', (e) => {
      mustEl<HTMLSelectElement>('cfg-scenario').value = (e.currentTarget as HTMLSelectElement).value;
      onConfigChange('scenario');
    });
    mustEl<HTMLSelectElement>('cfg-policy').addEventListener('change', () => onConfigChange('policy'));
    mustEl<HTMLSelectElement>('cfg-sched').addEventListener('change', () => onConfigChange('sched'));
    mustEl<HTMLSelectElement>('cfg-cpu').addEventListener('change', () => onConfigChange('cpu'));
    mustEl<HTMLSelectElement>('cfg-k').addEventListener('change', () => onConfigChange('k'));
    mustEl<HTMLInputElement>('cfg-seed').addEventListener('change', () => onConfigChange('seed'));
    // “复位加载”按钮：强制按当前表单配置重建场景。
    mustEl<HTMLButtonElement>('btn-reset-load').addEventListener('click', () => onConfigChange('button-reset'));

    // 运行/暂停切换与单步 10 tick（单步内部会先暂停连续运行）。
    mustEl<HTMLButtonElement>('btn-run-pause').addEventListener('click', () => this.toggleRunning());
    mustEl<HTMLButtonElement>('btn-step-10').addEventListener('click', () => this.stepMain(10));
    // 倍速按钮组：从按钮 data-speed 读取倍率并校验属于允许档位后生效。
    for (const id of ['speed-05', 'speed-1', 'speed-2', 'speed-5']) {
      mustEl<HTMLButtonElement>(id).addEventListener('click', () => {
        const s = Number(mustEl<HTMLButtonElement>(id).dataset.speed);
        if (Number.isFinite(s) && SPEED_LABEL[s]) this.setSpeed(s);
      });
    }

    // 自定义目标快进：读取输入框 tick 目标（非法时以当前 tick 兜底）并异步分段推进。
    mustEl<HTMLButtonElement>('btn-fast-forward').addEventListener('click', () => {
      const target = parseIntSafe(mustEl<HTMLInputElement>('ff-target-input').value, this.kernel.tick, 0);
      void this.fastForwardTo(target);
    });
    // 快捷预跑按钮：回填输入框到 S6 第一次相位切换前夕 4950 并立即快进。
    mustEl<HTMLButtonElement>('btn-ff-4950').addEventListener('click', () => {
      mustEl<HTMLInputElement>('ff-target-input').value = '4950';
      void this.fastForwardTo(4950);
    });
    // 快捷预跑按钮：回填输入框到 S6 首轮推荐观察点 7900 并立即快进。
    mustEl<HTMLButtonElement>('btn-ff-7900').addEventListener('click', () => {
      mustEl<HTMLInputElement>('ff-target-input').value = '7900';
      void this.fastForwardTo(7900);
    });

    // 手动半满页合并腾空按钮：立即触发一次主动整理并显示收益与 CPU 成本。
    mustEl<HTMLButtonElement>('btn-manual-compact').addEventListener('click', () => this.runManualCompact());
    // 外部任务到达速率滑块：input 事件实时更新倍率标签（‰ 转 x）并下发内核。
    const arrivalSlider = mustEl<HTMLInputElement>('slider-arrival-rate');
    arrivalSlider.addEventListener('input', () => {
      const val = parseIntSafe(arrivalSlider.value, 1000, 0);
      setText(mustEl('arrival-rate-label'), `${(val / 1000).toFixed(1)}x`);
      this.kernel.setArrivalRateMultiplier(val);
    });
    // 负载寿命比例滑块：input 事件实时更新千分比标签，偏离 1000‰ 时提示“已激活”注入比例。
    const lifeSlider = mustEl<HTMLInputElement>('slider-life-ratio');
    lifeSlider.addEventListener('input', () => {
      const val = parseIntSafe(lifeSlider.value, 1000, 0);
      setText(mustEl('life-ratio-label'), `${val}‰${val !== 1000 ? ' 已激活' : ''}`);
      this.kernel.setLifeRatioPermille(val);
    });

    // 注入短寿洪峰按钮：调用内核激励接口创建 12 个短寿 KLT，显示行内提示并立即刷新面板。
    mustEl<HTMLButtonElement>('btn-inject-burst').addEventListener('click', () => {
      this.kernel.injectShortLifeBurst();
      this.showInline(`已注入短寿洪峰（12 个短寿 KLT），当前 tick=${this.kernel.tick}`);
      this.refreshNow();
    });
    // 注入未知新程序按钮：生成冷启动程序并返回新 PID，同时弹出局部与全局两处提示。
    mustEl<HTMLButtonElement>('btn-inject-unknown').addEventListener('click', () => {
      const pid = this.kernel.injectUnknownProgram();
      this.showInline(`已注入未知新程序 PID=${pid}，观察其冷启动上下文与寿命推断变化`);
      this.showInlineGlobal(`已注入未知新程序 PID=${pid}`);
      this.refreshNow();
    });
    // 磁盘高负载激励按钮：追加 8 个磁盘 I/O 型 KLT 并立即刷新界面指标。
    mustEl<HTMLButtonElement>('btn-inject-disk').addEventListener('click', () => {
      this.kernel.injectDiskHighLoad();
      this.showInline(`已触发磁盘高负载（新增 8 个磁盘 I/O KLT），当前 tick=${this.kernel.tick}`);
      this.refreshNow();
    });

    // 进程过滤输入框：只重绘下方进程树子节点，不重建 input 本身，保证打字焦点与光标不中断。
    const filterInput = mustEl<HTMLInputElement>('proc-filter');
    filterInput.addEventListener('input', () => {
      if (this.currentSnap) this.updateProcessTree(this.currentSnap);
    });
    // “展开/折叠”按钮：当前可见分组全部展开时则全部折叠，否则全部展开。
    mustEl<HTMLButtonElement>('btn-proc-expand-all').addEventListener('click', () => {
      const nodes = Array.from(this.procGroups.values()).map((g) => g.details).filter((d) => !d.hidden);
      const allOpen = nodes.length > 0 && nodes.every((d) => d.open);
      for (const d of nodes) d.open = !allOpen;
      if (this.currentSnap) this.updateProcessTree(this.currentSnap);
    });

    // 进程树事件委托：点击“+ 线程”弹窗，点击“×”删除线程/自定义进程，点击“显示全部/收起”翻转 showAll 标记。
    const treeHost = mustEl('process-tree');
    treeHost.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      const addBtn = target?.closest<HTMLButtonElement>('.proc-add-thread-btn');
      if (addBtn) {
        event.preventDefault();
        event.stopPropagation();
        const pid = Number(addBtn.dataset.pid);
        this.openAddThreadModal(Number.isFinite(pid) ? pid : undefined);
        return;
      }
      const delBtn = target?.closest<HTMLButtonElement>('.thread-del-btn, .proc-del-btn');
      if (delBtn) {
        event.preventDefault();
        event.stopPropagation();
        const kind = delBtn.dataset.kind as 'kse' | 'ucb' | 'proc' | undefined;
        const id = Number(delBtn.dataset.id);
        const pid = Number(delBtn.dataset.pid);
        if (kind && Number.isFinite(id)) {
          this.deleteThreadOrProcess(kind, id, Number.isFinite(pid) ? pid : undefined);
        }
        return;
      }
      const btn = target?.closest<HTMLButtonElement>('.show-all-btn');
      if (!btn) return;
      const pid = Number(btn.dataset.pid);
      const refs = this.procGroups.get(pid);
      if (!refs) return;
      refs.details.dataset.showAll = refs.details.dataset.showAll === '1' ? '0' : '1';
      refs.lastSig = '';
      if (this.currentSnap) this.updateProcessTree(this.currentSnap);
    });

    // 自定义添加进程/线程弹窗绑定：顶部“+ 进程”默认预选新建进程，行内“+ 线程”预选该进程
    mustEl('btn-open-add-thread').addEventListener('click', () => this.openAddThreadModal('new_process'));
    const addModal = mustEl('add-thread-modal');
    const closeAddModal = (): void => { addModal.hidden = true; };
    mustEl('btn-close-add-thread').addEventListener('click', closeAddModal);
    mustEl('btn-cancel-add-thread').addEventListener('click', closeAddModal);
    addModal.addEventListener('click', (event) => {
      if (event.target === addModal) closeAddModal();
    });
    mustEl<HTMLSelectElement>('add-thread-pid').addEventListener('change', () => this.syncAddThreadModalFields());
    mustEl<HTMLSelectElement>('add-thread-model').addEventListener('change', () => this.syncAddThreadModalFields());
    mustEl<HTMLInputElement>('add-thread-count').addEventListener('input', () => this.updateAddThreadHint());
    mustEl<HTMLButtonElement>('btn-submit-add-thread').addEventListener('click', () => this.submitAddThreadForm());

    // 矩阵“复位视图”按钮与详情弹窗关闭途径：右上角 ×、点击遮罩空白处、按 Escape 键。
    mustEl('btn-matrix-reset-view').addEventListener('click', () => this.resetMatrixView());
    mustEl<HTMLSelectElement>('matrix-color-mode').addEventListener('change', (event) => {
      const v = (event.target as HTMLSelectElement).value;
      this.matrixColorMode = v === 'zone' ? 'zone' : 'usage';
      if (this.currentSnap) {
        this.updateMatrixZoneLegend(this.currentSnap.zoneConfigs);
        this.drawCurrentMatrix(this.lastFrameTs);
      }
    });
    mustEl('btn-close-page-modal').addEventListener('click', () => this.closePageModal());
    mustEl('page-modal').addEventListener('click', (event) => {
      if (event.target === mustEl('page-modal')) this.closePageModal();
    });
    window.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if (!mustEl('page-modal').hidden) this.closePageModal();
      if (!mustEl('v1-settings-modal').hidden) mustEl('v1-settings-modal').hidden = true;
      if (!mustEl('v1-actions-modal').hidden) mustEl('v1-actions-modal').hidden = true;
      if (!addModal.hidden) closeAddModal();
    });

    // “参数设置”与“快进与激励”弹窗开关及 ESC/遮罩关闭
    const settingsModal = mustEl('v1-settings-modal');
    const actionsModal = mustEl('v1-actions-modal');
    mustEl('btn-open-v1-settings').addEventListener('click', () => { settingsModal.hidden = false; });
    mustEl('btn-close-v1-settings').addEventListener('click', () => { settingsModal.hidden = true; });
    mustEl('btn-done-v1-settings').addEventListener('click', () => { settingsModal.hidden = true; });
    settingsModal.addEventListener('click', (event) => {
      if (event.target === settingsModal) settingsModal.hidden = true;
    });

    mustEl('btn-open-v1-actions').addEventListener('click', () => { actionsModal.hidden = false; });
    mustEl('btn-close-v1-actions').addEventListener('click', () => { actionsModal.hidden = true; });
    actionsModal.addEventListener('click', (event) => {
      if (event.target === actionsModal) actionsModal.hidden = true;
    });

    // 右栏洞察区标签页切换：主观决策流 vs 生命周期推断
    const tabDec = mustEl('tab-v1-decisions');
    const tabLife = mustEl('tab-v1-life');
    const paneDec = mustEl('v1-pane-decisions');
    const paneLife = mustEl('v1-pane-life');
    tabDec.addEventListener('click', () => {
      tabDec.classList.add('active');
      tabLife.classList.remove('active');
      paneDec.hidden = false;
      paneLife.hidden = true;
    });
    tabLife.addEventListener('click', () => {
      tabLife.classList.add('active');
      tabDec.classList.remove('active');
      paneLife.hidden = false;
      paneDec.hidden = true;
    });

    // 寿命上下文下拉框 change：记录选中的 allocSiteId（空值回到自动跟随最新），再刷新寿命面板。
    const lifeSelect = mustEl<HTMLSelectElement>('life-context-select');
    lifeSelect.addEventListener('change', () => {
      this.selectedLifeSite = lifeSelect.value || '__latest__';
      if (this.currentSnap) this.updateLifePanel(this.currentSnap);
    });
    // 寿命面板四个快捷按钮：分别切到最新活跃、S4 快站点、S4 慢站点、S6 biz_buf@N0。
    mustEl<HTMLButtonElement>('btn-life-latest').addEventListener('click', () => this.selectLifeSite('__latest__'));
    mustEl<HTMLButtonElement>('btn-life-s4-fast').addEventListener('click', () => this.selectLifeSite(SITE_S4_FAST));
    mustEl<HTMLButtonElement>('btn-life-s4-slow').addEventListener('click', () => this.selectLifeSite(SITE_S4_SLOW));
    mustEl<HTMLButtonElement>('btn-life-s6-biz').addEventListener('click', () => this.selectLifeSite(SITE_S6_BIZ));
  }

  // 刷新顶部配置摘要胶囊文案，方便弹窗关闭后一眼看清当前场景与策略
  private updateConfigSummary(): void {
    const cfg = this.readConfigValues();
    mustEl<HTMLSelectElement>('v1-quick-scenario').value = cfg.scenarioId;
    setText(
      mustEl('v1-cfg-summary'),
      `${cfg.scenarioId} · ${cfg.policyGroup} · K=${cfg.kConfig} · ${cfg.schedulerAlgorithm} · ${cfg.cpuCount}核 · seed=${cfg.rootSeed}`,
    );
  }

  // 程序化切换寿命观察上下文：强制刷新下拉选项（确保目标站点已存在），同步选中值并立即重绘。
  private selectLifeSite(site: string): void {
    this.selectedLifeSite = site;
    this.ensureLifeOptions(this.currentSnap?.lifeContexts ?? [], true);
    mustEl<HTMLSelectElement>('life-context-select').value = site;
    if (this.currentSnap) this.updateLifePanel(this.currentSnap);
  }

  // 绑定矩阵画布交互：滚轮以光标为中心缩放、左键拖拽平移、单击开详情、双击复位视图与悬停提示。
  private bindMatrixEvents(): void {
    const canvas = this.matrixCanvas;
    // 滚轮缩放：阻止页面滚动（passive:false），缩放范围夹在 1~8 倍。
    canvas.addEventListener('wheel', (event) => {
      event.preventDefault();
      const { mx, my } = this.localPoint(event.clientX, event.clientY);
      const nextScale = Math.max(1, Math.min(8, this.scale * (event.deltaY < 0 ? 1.2 : 1 / 1.2)));
      const gOld = getMatrixGeometry(this.matrixTotalFrames(), this.matrixCssSize, this.scale, this.panX, this.panY);
      const gBaseNew = getMatrixGeometry(this.matrixTotalFrames(), this.matrixCssSize, nextScale, 0, 0);
      // 求光标当前指向的逻辑格坐标 (cellX, cellY)，令新视图下该逻辑点仍落在光标 (mx, my) 处。
      const cellX = (mx - gOld.left) / gOld.cell;
      const cellY = (my - gOld.top) / gOld.cell;
      // 反解平移补偿量 panX/panY，实现“以鼠标指针为锚点”的缩放。
      this.scale = nextScale;
      this.panX = mx - cellX * gBaseNew.cell - gBaseNew.left;
      this.panY = my - cellY * gBaseNew.cell - gBaseNew.top;
      this.clampPan();
      this.updateZoomLabel();
      // 缩放后立即按新几何重算悬停位置与提示框内容。
      this.updateHover(mx, my);
    }, { passive: false });

    // 左键按下：记录拖拽起点与初始平移量，光标切换为抓取手势；非左键直接忽略。
    canvas.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      const p = this.localPoint(event.clientX, event.clientY);
      this.dragging = true;
      this.dragMoved = false;
      this.dragStartX = event.clientX;
      this.dragStartY = event.clientY;
      this.panStartX = this.panX;
      this.panStartY = this.panY;
      canvas.style.cursor = 'grabbing';
    });

    // 全局 mousemove（挂在 window 上，拖出画布外松手也能连续跟踪）：超过 4px 才认定为拖拽并平移。
    window.addEventListener('mousemove', (event) => {
      if (!this.dragging) return;
      const dx = event.clientX - this.dragStartX;
      const dy = event.clientY - this.dragStartY;
      if (Math.hypot(dx, dy) > 4) this.dragMoved = true;
      if (this.dragMoved) {
        this.panX = this.panStartX + dx;
        this.panY = this.panStartY + dy;
        this.clampPan();
      }
    });

    // 保存延迟单击定时器句柄，供后续双击事件取消未执行的单击动作。
    let singleClickTimer: number | undefined;
    // 全局 mouseup：结束拖拽；若未拖动且松手仍在画布内，则延迟 220ms 打开 PFN 详情弹窗。
    window.addEventListener('mouseup', (event) => {
      if (!this.dragging) return;
      this.dragging = false;
      canvas.style.cursor = 'crosshair';
      if (!this.dragMoved && this.isEventInsideCanvas(event)) {
        const p = this.localPoint(event.clientX, event.clientY);
        const pfn = pfnAtCanvasPoint(this.matrixTotalFrames(), this.matrixCssSize, this.scale, this.panX, this.panY, p.mx, p.my);
        if (pfn >= 0) {
          if (singleClickTimer !== undefined) window.clearTimeout(singleClickTimer);
          // 为什么用 220ms 消歧：防止弹窗遮罩吞掉第二次点击——单击稍等 220ms 才弹详情，
          // 若期间发生双击则取消本次弹窗直接复位视图，避免第一次弹窗遮罩盖住画布导致第二次点击落在遮罩上。
          singleClickTimer = window.setTimeout(() => {
            singleClickTimer = undefined;
            this.openPageModal(pfn);
          }, 220);
        }
      }
    });

    // 画布内移动：实时更新悬停 PFN 与高亮框、悬浮提示框。
    canvas.addEventListener('mousemove', (event) => {
      const p = this.localPoint(event.clientX, event.clientY);
      this.updateHover(p.mx, p.my);
    });
    // 鼠标离开画布：清除悬停 PFN 与 data-hover-pfn 属性，并隐藏提示框。
    canvas.addEventListener('mouseleave', () => {
      this.hoverPfn = -1;
      canvas.dataset.hoverPfn = '';
      mustEl('matrix-tooltip').hidden = true;
    });
    // 双击画布：先取消 220ms 内尚未触发的单击弹窗定时器，阻止默认行为并复位缩放与平移。
    canvas.addEventListener('dblclick', (event) => {
      if (singleClickTimer !== undefined) {
        window.clearTimeout(singleClickTimer);
        singleClickTimer = undefined;
      }
      event.preventDefault();
      this.resetMatrixView();
    });
  }

  // 判断鼠标事件坐标是否仍落在画布可视矩形范围内（防止在画布外松手误弹详情）。
  private isEventInsideCanvas(event: MouseEvent): boolean {
    const r = this.matrixCanvas.getBoundingClientRect();
    return event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom;
  }

  // 把鼠标客户端坐标换算为画布 CSS 逻辑坐标：扣除画布左/上偏移并按逻辑边长与实际显示宽之比缩放。
  private localPoint(clientX: number, clientY: number): { mx: number; my: number } {
    const r = this.matrixCanvas.getBoundingClientRect();
    const ratio = r.width > 0 ? this.matrixCssSize / r.width : 1;
    return { mx: (clientX - r.left) * ratio, my: (clientY - r.top) * ratio };
  }

  // 获取当前矩阵总物理片数，优先取快照中的 zoneIndex 长度。
  private matrixTotalFrames(): number {
    return this.currentSnap?.memory.zoneIndex.length ?? this.kernel.getConfig().totalFrames;
  }

  // 限制平移偏移范围在 ±0.85×画布边长×缩放倍率 内，防止矩阵被拖到完全看不见。
  private clampPan(): void {
    const limit = this.matrixCssSize * this.scale * 0.85;
    this.panX = Math.max(-limit, Math.min(limit, this.panX));
    this.panY = Math.max(-limit, Math.min(limit, this.panY));
  }

  // 复位矩阵视图到 1 倍缩放、零平移，并刷新缩放标签文本。
  private resetMatrixView(): void {
    this.scale = 1;
    this.panX = 0;
    this.panY = 0;
    this.updateZoomLabel();
  }

  // 更新右上角“缩放 X.X×”标签，非 1 倍时附带双击复位提示。
  private updateZoomLabel(): void {
    setText(mustEl('matrix-zoom-label'), `缩放 ${this.scale.toFixed(1)}×${this.scale === 1 ? '' : '（双击复位）'}`);
  }

  // 根据矩阵容器可用宽高取最小值作为正方形画布边长（最小 200px），尺寸变化时同步 CSS 宽高。
  private resizeMatrixCanvas(): void {
    // .matrix-stage 的 padding 为 8px（上下左右共 16px），clientWidth 含内边距，须扣除完整 16px。
    const w = this.matrixStage.clientWidth - 16;
    const h = this.matrixStage.clientHeight - 16;
    const size = Math.max(200, Math.floor(Math.min(w, h)));
    if (size !== this.matrixCssSize) {
      this.matrixCssSize = size;
      this.matrixCanvas.style.width = `${size}px`;
      this.matrixCanvas.style.height = `${size}px`;
    } else {
      // 尺寸未变时也确保底层 DPR 像素缓冲与变换矩阵处于就绪状态。
      prepareSquareCanvas(this.matrixCanvas, size);
    }
  }

  // 更新悬停状态与提示框：反查鼠标下的 PFN，填充页片摘要并自动避让容器右/下边缘。
  private updateHover(mx: number, my: number): void {
    this.lastHoverMx = mx;
    this.lastHoverMy = my;
    const total = this.matrixTotalFrames();
    // 用当前缩放与平移参数把画布局部坐标反算为 PFN。
    const pfn = pfnAtCanvasPoint(total, this.matrixCssSize, this.scale, this.panX, this.panY, mx, my);
    this.hoverPfn = pfn;
    const canvas = this.matrixCanvas;
    // 同步 data-hover-pfn 供测试断言或外部样式使用。
    canvas.dataset.hoverPfn = pfn >= 0 ? String(pfn) : '';
    const tooltip = mustEl('matrix-tooltip');
    // 未命中有效格子或快照未就绪时隐藏提示框。
    if (pfn < 0 || !this.currentSnap) {
      tooltip.hidden = true;
      return;
    }
    // 取该物理页的描述信息填充提示框各行，并附带行列坐标。
    const info = this.describePage(pfn);
    tooltip.hidden = false;
    setText(mustEl('tt-title'), `PFN ${pfn}  （行 ${Math.floor(pfn / Math.ceil(Math.sqrt(total)))} · 列 ${pfn % Math.ceil(Math.sqrt(total))}）`);
    setText(mustEl('tt-zone'), info.zoneLabel);
    setText(mustEl('tt-owner'), info.ownerLabel);
    setText(mustEl('tt-slot'), info.slotLabel);
    setText(mustEl('tt-live'), info.liveLabel);
    setText(mustEl('tt-life'), info.lifeLabel);
    setText(mustEl('tt-usage'), this.pageUsageLabel(this.getPageCategoryArray()[pfn] ?? PAGE_CAT.BIZ, info.flags));
    setText(mustEl('tt-fill'), info.fillLabel);

    // 把鼠标逻辑坐标换算回 stage 容器内的像素坐标。
    const stageRect = this.matrixStage.getBoundingClientRect();
    const canvasRect = canvas.getBoundingClientRect();
    const localLeft = canvasRect.left - stageRect.left + (mx / this.matrixCssSize) * canvasRect.width;
    const localTop = canvasRect.top - stageRect.top + (my / this.matrixCssSize) * canvasRect.height;
    // 右侧剩余空间不足 230px 时改放到光标左侧，垂直方向夹在容器上下边距内。
    const left = localLeft + 230 > stageRect.width ? localLeft - 246 : localLeft + 14;
    const top = Math.max(4, Math.min(stageRect.height - 190, localTop + 12));
    tooltip.style.left = `${Math.max(4, left)}px`;
    tooltip.style.top = `${top}px`;
  }

  private describePage(pfn: number): {
    zoneLabel: string; ownerLabel: string; slotLabel: string; liveLabel: string;
    lifeLabel: string; fillLabel: string; flags: number; page: ReturnType<Kernel['memory']['getSlabPage']>;
    ownerRaw: number; blocks: BlockRecord[];
  } {
    // 读取矩阵渲染所需的并行数组与 Slab 页元数据；快照未就绪时回退直接读内存渲染快照。
    const snap = this.currentSnap;
    const render = snap?.memory ?? this.kernel.memory.getRenderSnapshot();
    const zones = snap?.zoneConfigs ?? [];
    const flags = render.flagBits[pfn] ?? 0;
    const zi = render.zoneIndex[pfn] ?? 255;
    const ownerRaw = render.owner ? (render.owner[pfn] ?? -1) : -1;
    const fill = render.fillPermille[pfn] ?? 0;
    const page = this.kernel.memory.getSlabPage(pfn);
    const z: ZoneConfig | undefined = zi >= 0 && zi < zones.length ? zones[zi] : undefined;

    // 区域文字判定与矩阵染色保持同一优先级：G3 私闲 > G3 栈借 > FreePool > 全局混放 > 普通寿命区。
    let zoneLabel = '未知归属';
    if (flags & 8) zoneLabel = `G3 私有空闲配额 · ${z?.labelName ?? `区 ${zi}`}`;
    else if (flags & 16) zoneLabel = `G3 基础设施借用栈页 · ${z?.labelName ?? `区 ${zi}`}`;
    else if (zi === 255 || ownerRaw === -1) zoneLabel = '公共空闲片池 FreePool';
    else if (zi === 254 || ownerRaw === -2) zoneLabel = '全局混放占用（owner=-2）';
    else zoneLabel = `${z?.labelName ?? '寿命区'} [${z?.classBucket ?? ''}]`;

    // 汇总覆盖该 PFN 的存活块：先查 Slab 槽位表中的 blockId，再扫描账本中 pfns 列表包含该页的块。
    const blocksMap = new Map<number, BlockRecord>();
    if (page) {
      for (let i = 0; i < page.slotBlocks.length; i += 1) {
        const bid = page.slotBlocks[i] ?? 0;
        if (bid > 0) {
          const b = this.kernel.memory.getBlock(bid);
          if (b) blocksMap.set(b.blockId, b);
        }
      }
    }
    // 补充非 Slab（Frame-Group 独占片组）块记录，用 Map 按 blockId 去重并按编号排序。
    for (const b of this.kernel.memory.getAllBlocks()) {
      if (!b.freed && b.pfns.includes(pfn)) blocksMap.set(b.blockId, b);
    }
    const blocks = Array.from(blocksMap.values()).sort((a, b) => a.blockId - b.blockId);

    // 生成属主说明文字：区分 Slab 共享页/进程私有页、空闲池、全局混放与多属主块覆盖情况。
    let ownerLabel = String(ownerRaw);
    if (page) ownerLabel = page.isSharedPage || page.ownerPid === -1 ? '-1（共享页 isSharedPage=true）' : `${page.ownerPid}（进程私有）`;
    else if (ownerRaw === -1) ownerLabel = '-1（FreePool 空闲）';
    else if (ownerRaw === -2) ownerLabel = '-2（全局混放占用）';
    else if (flags & 8) ownerLabel = `${ownerRaw}（G3 私有池未占用）`;
    else if (blocks.length > 0) {
      // Frame-Group 块可能跨进程共享物理片，最多列出前 5 个属主 PID 并附总数。
      const owners = Array.from(new Set(blocks.map((b) => b.ownerPidForMapping)));
      ownerLabel = owners.slice(0, 5).join(', ') + (owners.length > 5 ? ` 等 ${owners.length} 个属主` : '');
    }

    return {
      zoneLabel,
      ownerLabel,
      // Slab 页展示槽尺寸与页类型，非 Slab 展示独占片组说明。
      slotLabel: page ? `${page.slotSize} B（${page.pageKind}）` : 'Frame-Group 独占片组（4096B/片）',
      liveLabel: page ? `${page.liveSlots} / ${page.totalSlots} 槽` : `${blocks.length} 个存活块覆盖`,
      lifeLabel: page?.pageLifeClass ?? (flags & 8 ? 'G3_FREE_QUOTA' : 'N/A（非 Slab 页）'),
      fillLabel: `${permilleToPercent(fill)} (${fill}‰)`,
      flags,
      page,
      ownerRaw,
      blocks,
    };
  }

  // 打开指定 PFN 的详情弹窗：先记录目标 PFN 并填充数据，再取消隐藏遮罩。
  private openPageModal(pfn: number): void {
    this.openModalPfn = pfn;
    this.populatePageModal();
    mustEl('page-modal').hidden = false;
  }

  // 关闭详情弹窗：重置 openModalPfn 为 -1，停止后续定时刷新该弹窗。
  private closePageModal(): void {
    this.openModalPfn = -1;
    mustEl('page-modal').hidden = true;
  }

  // 填充详情弹窗的 12 项指标网格与下方覆盖块明细表。
  private populatePageModal(): void {
    const pfn = this.openModalPfn;
    if (pfn < 0) return;
    const d = this.describePage(pfn);
    mustEl('page-modal-title').textContent = `物理页片详情 · PFN ${pfn}`;
    const setVal = (id: string, text: string): void => setText(mustEl(id), text);
    setVal('pd-pfn', `${pfn}（页大小 4KB）`);
    setVal('pd-zone', d.zoneLabel);
    // 属主标签与共享页标记：共享页提示禁止跨槽合并，非 Slab 页检查块级共享属性。
    setVal('pd-owner', d.ownerLabel);
    setVal('pd-shared', d.page ? (d.page.isSharedPage ? '是（禁止跨槽合并）' : '否（私有 Slab）') : (d.blocks.some((b) => b.isShared) ? '含共享块' : '否 / 内核块'));
    // 依次写入尺寸档、存活槽数、寿命分类与槽占用率（百分比+千分比）。
    setVal('pd-slot', d.slotLabel);
    setVal('pd-live', d.liveLabel);
    setVal('pd-life', d.lifeLabel);
    setVal('pd-fill', d.fillLabel);
    // 把 flagBits 位掩码逐位展开为栈/DMA/共享/私闲/栈借五个 0/1 指示，方便对照矩阵纹理。
    setVal('pd-flags', `flagBits=${d.flags} [栈:${d.flags & 1 ? 1 : 0} DMA:${d.flags & 2 ? 1 : 0} 共享:${d.flags & 4 ? 1 : 0} 私闲:${d.flags & 8 ? 1 : 0} 栈借:${d.flags & 16 ? 1 : 0}]`);
    // 聚簇站点 id、覆盖块总数以及 Slab 钉住槽数（Frame-Group 显示类型名）。
    setVal('pd-cluster', d.page?.clusterSiteId ?? '—');
    setVal('pd-blocks-count', `${d.blocks.length} 个块`);
    setVal('pd-pin', d.page ? `pinnedSlotCount=${d.page.pinnedSlotCount}` : 'Frame-Group');

    // 构建覆盖块明细表格片段：最多展示前 200 条防止超大块表撑爆 DOM。
    const tbody = mustEl('page-blocks-body');
    const frag = document.createDocumentFragment();
    for (const b of d.blocks.slice(0, 200)) {
      const tr = el('tr');
      tr.appendChild(el('td', 'mono', String(b.blockId)));
      tr.appendChild(el('td', '', `${b.sizeBytes} B`));
      // 虚拟地址格式化为大写十六进制；句柄持有标签用逗号连接，已释放块单独标注。
      tr.appendChild(el('td', 'mono', `0x${b.vaddr.toString(16).toUpperCase()}`));
      tr.appendChild(el('td', '', b.freed ? '已释放' : Array.from(b.handleHolders).join(', ') || '—'));
      tr.appendChild(el('td', '', String(b.dmaPinCount)));
      tr.appendChild(el('td', 'wrap mono', b.allocSiteId));
      frag.appendChild(tr);
    }
    // 无存活块时给出跨 6 列的占位说明行（常见于公共空闲片或私闲配额片）。
    if (d.blocks.length === 0) {
      const tr = el('tr');
      const td = el('td', 'muted', '该页当前无存活块记录（公共空闲片或 G3 私有空闲配额片）');
      td.colSpan = 6;
      tr.appendChild(td);
      frag.appendChild(tr);
    }
    tbody.replaceChildren(frag);
  }

  // 切换运行/暂停状态；快进进行中禁止切换以免并发推进内核。
  toggleRunning(): void {
    if (this.ffInProgress) return;
    this.isRunning = !this.isRunning;
    this.updateRunButton();
  }

  // 显式设置运行状态并同步按钮外观。
  setRunning(value: boolean): void {
    this.isRunning = value;
    this.updateRunButton();
  }

  // 更新运行/暂停按钮的文案、active 高亮类与 data-running 属性。
  private updateRunButton(): void {
    const btn = mustEl<HTMLButtonElement>('btn-run-pause');
    setText(btn, this.isRunning ? '⏸ 暂停' : '▶ 开始');
    btn.classList.toggle('active', this.isRunning);
    btn.dataset.running = this.isRunning ? 'true' : 'false';
  }

  // 设置仿真倍速，并刷新四个倍速按钮及顶部倍速徽标的选中状态。
  setSpeed(speed: number): void {
    this.speed = speed;
    for (const id of ['speed-05', 'speed-1', 'speed-2', 'speed-5']) {
      const btn = mustEl<HTMLButtonElement>(id);
      btn.classList.toggle('speed-active', Number(btn.dataset.speed) === speed);
    }
    setText(mustEl('v1-speed-badge'), SPEED_LABEL[speed] ?? `${speed}x`);
  }

  // 单步推进指定 tick（默认 10）：先暂停连续运行并清空 tick 积累欠账，再步进并强制刷新界面。
  stepMain(ticks = 10): void {
    if (this.ffInProgress) return;
    this.isRunning = false;
    this.updateRunButton();
    this.tickDebt = 0;
    this.kernel.step(Math.max(1, Math.floor(ticks)));
    this.refreshNow();
  }

  // 菜单触发的复位入口：沿用当前配置面板参数重新加载场景。
  resetFromMenu(): void {
    this.reloadFromConfig('已通过菜单/按钮复位当前场景');
  }

  // 按当前配置完整重载内核场景，并清空所有跨帧缓存、动效、悬停与进程树签名。
  private reloadFromConfig(reason: string): void {
    if (this.ffInProgress) return;
    // 读取并校验表单配置，把规范化后的种子回填到输入框。
    const cfg = this.readConfigValues();
    mustEl<HTMLInputElement>('cfg-seed').value = String(cfg.rootSeed);
    // 先下发内核静态配置，再装载场景外部到达计划，最后恢复两个滑块的在线激励参数。
    this.kernel.configure({
      policyGroup: cfg.policyGroup,
      kConfig: cfg.kConfig,
      cpuCount: cfg.cpuCount,
      schedulerAlgorithm: cfg.schedulerAlgorithm,
      scenarioId: cfg.scenarioId,
      rootSeed: cfg.rootSeed,
    });
    this.kernel.loadScenario(cfg.scenarioId, cfg.rootSeed);
    spawnScenarioMatchedThreads(this.kernel, cfg.scenarioId, 'initial');
    this.kernel.setArrivalRateMultiplier(parseIntSafe(mustEl<HTMLInputElement>('slider-arrival-rate').value, 1000, 0));
    this.kernel.setLifeRatioPermille(parseIntSafe(mustEl<HTMLInputElement>('slider-life-ratio').value, 1000, 0));

    // 清空时间欠账与上一段仿真的动效/比较基线/事件去重集合。
    this.tickDebt = 0;
    this.effects = [];
    this.flows = [];
    this.prevZoneIndex = null;
    this.prevMovedSlots = 0;
    this.blockCache.clear();
    this.consumedEvents = new WeakSet<object>();
    // 寿命观察目标重置为自动跟随最新，隐藏旧悬停提示框。
    this.selectedLifeSite = '__latest__';
    this.lifeOptionSig = '';
    this.hoverPfn = -1;
    this.matrixCanvas.dataset.hoverPfn = '';
    mustEl('matrix-tooltip').hidden = true;
    // 预热新场景的块位置缓存并作废进程树行签名，强制全量重绘一次。
    for (const b of this.kernel.memory.getAllBlocks()) {
      if (!b.freed) this.blockCache.set(b.blockId, b.pfns.slice());
    }
    for (const refs of this.procGroups.values()) refs.lastSig = '';
    this.updateConfigSummary();
    this.showCfgToast(`${reason}：${cfg.scenarioId} · ${cfg.policyGroup}`);
    this.refreshNow();
  }

  // 顶部配置栏临时提示：4.6 秒后自动清空，新提示会重置计时。
  private showCfgToast(text: string): void {
    if (this.cfgToastTimer !== undefined) window.clearTimeout(this.cfgToastTimer);
    setText(mustEl('cfg-toast'), text);
    this.cfgToastTimer = window.setTimeout(() => setText(mustEl('cfg-toast'), ''), 4600);
  }

  // 底部控制行内提示：6.5 秒后自动清空。
  private showInline(text: string): void {
    if (this.inlineToastTimer !== undefined) window.clearTimeout(this.inlineToastTimer);
    setText(mustEl('v1-inline-toast'), text);
    this.inlineToastTimer = window.setTimeout(() => setText(mustEl('v1-inline-toast'), ''), 6500);
  }

  // 触发全局成功样式浮层提示。
  private showInlineGlobal(text: string): void {
    showGlobalToast(text, 'success');
  }

  // 执行一次手动半满页合并腾空：展示搬移槽数、腾空页数与 2×movedSlots 的 CPU 成本核对。
  runManualCompact(): void {
    if (this.ffInProgress) return;
    const report = this.kernel.runManualCompact();
    this.refreshNow();
    const msg = `手动整理完成：搬移 ${report.movedSlots} 槽 · 腾空归还 ${report.reclaimedPages} 页 · CPU 成本 ${report.cpuTicksSpent} ticks（2×movedSlots=${2 * report.movedSlots}）`;
    this.showInline(msg);
    // 确实腾空出整片页时用成功色提示，否则用普通信息色。
    showGlobalToast(msg, report.reclaimedPages > 0 ? 'success' : 'info');
  }

  // 异步预跑快进到目标 tick：分批纯 kernel.step 推进并定时让出主线程，保证结果与 1x 连续播放一致。
  async fastForwardTo(targetTick: number): Promise<void> {
    if (this.ffInProgress) return;
    const target = Math.max(0, Math.floor(targetTick));
    // 目标不超前于当前 tick 时不做反向回退，直接提示无需快进。
    if (target <= this.kernel.tick) {
      const msg = `当前 tick=${this.kernel.tick} 已 ≥ 目标 ${target}，无需快进（不反向步进）`;
      this.showInline(msg);
      showGlobalToast(msg, 'warning');
      return;
    }
    // 置快进互斥锁、记录原运行状态以便结束后恢复，并禁用按钮、显示进度条。
    this.ffInProgress = true;
    const wasRunning = this.isRunning;
    const btn = mustEl<HTMLButtonElement>('btn-fast-forward');
    btn.disabled = true;
    const bar = mustEl('ff-progress-bar');
    const track = mustEl('ff-progress-track');
    track.hidden = false;
    const startTick = this.kernel.tick;
    const span = target - startTick;
    try {
      while (this.kernel.tick < target) {
        // 每批最多推进 40 tick（约 8~12ms 计算量）即让出主线程渲染一帧进度条，避免大批次造成 200ms 级顿挫；分批顺序 step 结果与整批完全一致。
        const n = Math.min(40, target - this.kernel.tick);
        this.kernel.step(n);
        const done = this.kernel.tick - startTick;
        const pct = span > 0 ? (done * 100) / span : 100;
        setText(btn, `快进到 ${this.kernel.tick}/${target}`);
        setWidthPercent(bar, pct);
        setText(mustEl('ff-progress-text'), `${this.kernel.tick}/${target}`);
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      }
      // 快进完成后恢复之前的运行/暂停状态并清空时间欠账。
      this.tickDebt = 0;
      this.isRunning = wasRunning;
      this.updateRunButton();
      const msg = `已纯 kernel.step 快进到 tick=${this.kernel.tick}（目标 ${target}），结果与 1x 连续播放一致`;
      this.showInline(msg);
      showGlobalToast(msg, 'success');
    } finally {
      // 无论成功或异常都恢复按钮与进度条，并清空过期动效避免跨越大段历史产生残影。
      btn.disabled = false;
      setText(btn, '⏩ 预跑快进到 tick');
      track.hidden = true;
      this.ffInProgress = false;
      this.prevZoneIndex = null;
      this.prevMovedSlots = this.kernel.getMetricsSnapshot().movedSlots;
      this.effects = [];
      this.flows = [];
      this.consumedEvents = new WeakSet<object>();
      this.refreshNow();
    }
  }

  // 立即刷新全部面板与矩阵画布（按钮、外部激励或菜单刷新调用）。
  refreshNow(): void {
    this.fetchSnapshot(this.lastFrameTs, true);
    this.drawCurrentMatrix(this.lastFrameTs);
  }

  // 拉取一份内核快照并分发到各面板更新；低频面板（进程树/决策/寿命）按节流间隔刷新。
  private fetchSnapshot(ts: number, forcePanels: boolean): void {
    const snap = this.kernel.snapshot();
    // 在覆盖 currentSnap 前先取出旧的累计搬移槽数，供稍后判断增量搬移。
    const prevMetricsMoved = this.currentSnap?.metrics.movedSlots ?? snap.metrics.movedSlots;
    this.currentSnap = snap;
    setText(mustEl('v1-tick'), String(snap.tick));

    // 高频轻量面板每次快照都更新：全局指标条、动态份额条与模式标签。
    this.updateMetricsStrip(snap);
    this.shareRenderer.update(
      snap.memory.layoutMode,
      snap.memory.freePoolFrames,
      snap.memory.zoneIndex.length,
      snap.zoneSummaries,
      snap.zoneConfigs,
    );
    setText(mustEl('matrix-mode-label'), `${snap.memory.layoutMode} · ${snap.zoneConfigs.length} 区 · ${snap.memory.zoneIndex.length} 片`);
    this.updateMatrixZoneLegend(snap.zoneConfigs);

    // 进程树、决策旁白与寿命面板较重，未强制刷新时按 330ms 节流更新。
    if (ts - this.lastTreeTs >= 330 || forcePanels) {
      this.lastTreeTs = ts;
      this.updateProcessTree(snap);
      this.updateDecisionList(snap);
      this.updateLifePanel(snap);
    }

    // 消费增量事件生成画布动效，并维护最近快照时间戳。
    this.consumeSnapshotEvents(snap, ts, prevMetricsMoved);
    this.lastSnapshotTs = ts;
    // 悬停提示框若正打开，随快照更新内容保证数值不滞后。
    if (!mustEl('matrix-tooltip').hidden && this.hoverPfn >= 0) {
      this.updateHover(this.lastHoverMx, this.lastHoverMy);
    }
    if (this.openModalPfn >= 0 && forcePanels) this.populatePageModal();
  }

  // 消费快照中的近期分配/释放事件与分区归属变化，生成对应格子的动效与整理流线。
  private consumeSnapshotEvents(snap: ReturnType<Kernel['snapshot']>, ts: number, prevMoved: number): void {
    // 更新块位置缓存并维持 LRU 上限 8192 条：先删再插实现移到 Map 尾部，超限时淘汰最久未用项。
    const remember = (blockId: number, pfns: readonly number[]): void => {
      this.blockCache.delete(blockId);
      this.blockCache.set(blockId, pfns.slice());
      while (this.blockCache.size > 8192) {
        const oldest = this.blockCache.keys().next().value as number | undefined;
        if (oldest === undefined) break;
        this.blockCache.delete(oldest);
      }
    };

    for (const ev of snap.recentEvents) {
      // 用 WeakSet 按事件对象引用去重，同一事件在多次快照中出现时只播放一次动效。
      if (this.consumedEvents.has(ev)) continue;
      this.consumedEvents.add(ev);
      if (ev.type === 'ALLOC') {
        // 分配事件：优先从位置索引取 PFN 列表，兜底查块账本；记入缓存并推送最多 32 格的蓝色扩散动效。
        const loc = this.kernel.memory.getBlockLocation(ev.blockId);
        const pfns = loc?.pfns ?? this.kernel.memory.getBlock(ev.blockId)?.pfns ?? [];
        if (pfns.length > 0) {
          remember(ev.blockId, pfns);
          this.effects.push({ kind: 'alloc', pfns: pfns.slice(0, 32), startTs: ts, durationMs: 900 });
        }
      } else if (ev.type === 'FREE') {
        // 释放事件：块释放后位置已失效，从先前缓存的 PFN 列表取最多 16 格播放灰色释放波纹并移除缓存。
        const cached = this.blockCache.get(ev.blockId);
        if (cached) {
          this.effects.push({ kind: 'free', pfns: cached.slice(0, 16), startTs: ts, durationMs: 760 });
          this.blockCache.delete(ev.blockId);
        }
      }
    }

    // 对比上一帧与当前帧 zoneIndex：从非 255（非 FreePool）变为 255 的格子说明有整片归还公共池。
    const curZ = snap.memory.zoneIndex;
    if (this.prevZoneIndex && this.prevZoneIndex.length === curZ.length) {
      const reclaimed: number[] = [];
      for (let i = 0; i < curZ.length; i += 1) {
        if ((this.prevZoneIndex[i] ?? 255) !== 255 && curZ[i] === 255) reclaimed.push(i);
      }
      if (reclaimed.length > 0) {
        // 回收片超过 90 个时均匀抽样 90 个播放收缩冲击环，避免全屏同时绘制过重。
        const sample = reclaimed.length <= 90
          ? reclaimed
          : Array.from({ length: 90 }, (_, i) => reclaimed[Math.floor((i * reclaimed.length) / 90)] ?? reclaimed[0]!).filter((n) => n !== undefined);
        this.effects.push({ kind: 'shrink', pfns: sample, startTs: ts, durationMs: 1050 });
      }
    }
    // 深拷贝当前 zoneIndex 作为下一帧比较基线。
    this.prevZoneIndex = new Uint8Array(curZ);

    // 累计搬移槽数增加说明内核刚执行了半满页合并：按增量生成整理流线。
    const moved = snap.metrics.movedSlots;
    if (moved > prevMoved) {
      this.spawnCompactFlows(moved - prevMoved);
    }
    this.prevMovedSlots = moved;

    // 限制动效与流线队列上限（160 / 72 条），淘汰最旧项防止内存无限增长。
    if (this.effects.length > 160) this.effects.splice(0, this.effects.length - 160);
    if (this.flows.length > 72) this.flows.splice(0, this.flows.length - 72);
  }

  // 为内存整理生成直观的源页->目标页流线：从最不满的非共享页指向空位最多的同区页。
  private spawnCompactFlows(countHint: number): void {
    // 只考虑非共享且未满的 Slab 页；源按存活槽升序（越空越优先被腾空），目标按空槽数降序。
    const pages = this.kernel.memory.getSlabPages().filter((p) => !p.isSharedPage && p.liveSlots < p.totalSlots);
    const sources = pages.filter((p) => p.liveSlots > 0).sort((a, b) => a.liveSlots - b.liveSlots || a.pfn - b.pfn);
    const targets = pages.slice().sort((a, b) => (b.totalSlots - b.liveSlots) - (a.totalSlots - a.liveSlots) || a.pfn - b.pfn);
    if (sources.length === 0 || targets.length === 0) return;
    // 流线数量夹在 3~20 条之间。
    const n = Math.max(3, Math.min(20, countHint));
    for (let i = 0; i < n; i += 1) {
      const src = sources[i % sources.length];
      // 优先选同一寿命区内的其它目标页（真实整理同区聚拢），找不到再退到任意其它页。
      const dst = targets.find((t) => t.pfn !== src?.pfn && t.ownerZone === src?.ownerZone)
        ?? targets.find((t) => t.pfn !== src?.pfn);
      if (!src || !dst) continue;
      // 各条流线错开 45ms 起步、持续 1.5~1.86 秒，形成错峰流动感。
      this.flows.push({
        fromPfn: src.pfn,
        toPfn: dst.pfn,
        startTs: this.lastFrameTs + i * 45,
        durationMs: 1500 + (i % 4) * 120,
      });
    }
  }

  // 用当前快照绘制物理矩阵，传入缩放平移、动效、流线与悬停 PFN；绘制前清理已过期动效。
  private drawCurrentMatrix(ts: number): void {
    const snap = this.currentSnap;
    if (!snap) return;
    this.effects = this.effects.filter((e) => ts - e.startTs < e.durationMs);
    this.flows = this.flows.filter((f) => ts - f.startTs < f.durationMs);
    drawMatrix(this.matrixCanvas, {
      cssSizeHint: this.matrixCssSize,
      snap: snap.memory,
      zones: snap.zoneConfigs,
      totalFrames: snap.memory.zoneIndex.length,
      scale: this.scale,
      panX: this.panX,
      panY: this.panY,
      ts,
      effects: this.effects,
      flows: this.flows,
      highlightPfn: this.hoverPfn,
      showFlags: true,
      colorMode: this.matrixColorMode,
      pageCategory: this.matrixColorMode === 'usage' ? this.getPageCategoryArray() : undefined,
    });
  }

  // 基于公开只读接口派生每片物理页的用途分类（纯 UI 层缓存，随快照对象更换重算一次，不触碰内核任何状态）。
  private getPageCategoryArray(): Uint8Array {
    const snap = this.currentSnap;
    if (this.pageCatCache && snap && this.pageCatCache.snap === snap) return this.pageCatCache.arr;
    const total = this.matrixTotalFrames();
    const arr = new Uint8Array(total);
    arr.fill(PAGE_CAT.BIZ);
    const mm = this.kernel.memory;
    // 先按非 Slab 独占片组的存活块所属通道标出栈、页缓存与其他内核缓冲。
    for (const b of mm.getAliveBlocks()) {
      if (b.freed || b.isSlabSlot) continue;
      let cat: number = PAGE_CAT.BIZ;
      if (b.channel === 'USER_STACK' || b.channel === 'KERNEL_STACK') cat = PAGE_CAT.STACK;
      else if (b.channel === 'KERNEL_BUFFER') {
        cat = b.allocSiteId === 'kernel_page_cache@inode_page' ? PAGE_CAT.CACHE : PAGE_CAT.KERNEL_BUF;
      }
      for (const pfn of b.pfns) {
        if (pfn >= 0 && pfn < total) arr[pfn] = cat;
      }
    }
    // 内核 Slab 页（pageKind='KERNEL'）同样属于内核缓冲而非用户业务寿命页，归入中性内核缓冲色。
    for (let pfn = 0; pfn < total; pfn += 1) {
      const page = mm.getSlabPage(pfn);
      if (page && page.pageKind === 'KERNEL') arr[pfn] = PAGE_CAT.KERNEL_BUF;
    }
    this.pageCatCache = { snap: snap ?? null, arr };
    return arr;
  }

  private pageUsageLabel(cat: number, flags: number): string {
    if (cat === PAGE_CAT.STACK) return '栈基础设施页（USER_STACK / KERNEL_STACK）';
    if (cat === PAGE_CAT.CACHE) return '内核页缓存（固定回退普通区，可 LRU 回收）';
    if (cat === PAGE_CAT.KERNEL_BUF) return '套接字/内核缓冲（固定回退普通区）';
    if (flags & 8) return 'G3 区私有空闲配额片';
    return '业务寿命分流页（经在线寿命推断选区）';
  }

  // 更新底部 5 个核心指标胶囊与“持锁异常退出”告警徽标（仅在大于 0 时显示告警）。
  private updateMetricsStrip(snap: ReturnType<Kernel['snapshot']>): void {
    const total = snap.memory.zoneIndex.length;
    const free = snap.memory.freePoolFrames;
    setText(mustEl('m-freepool'), `${free} / ${total} (${((free * 100) / total).toFixed(1)}%)`);
    setText(mustEl('m-admission'), permilleToPercent(snap.metrics.admissionRatePermille));
    setText(mustEl('m-freed'), String(snap.metrics.blocksFreedCount));
    setText(mustEl('m-retained'), permilleToPercent(snap.metrics.retainedPagePermille));
    setText(mustEl('m-oom'), String(snap.metrics.oomRejectCount));
    // 持锁异常退出计数为 0 时隐藏徽标，一旦出现立即红色告警展示。
    const abnormal = snap.metrics.abnormalLockExitCount;
    const badge = mustEl('abnormal-lock-badge');
    badge.hidden = abnormal <= 0;
    setText(badge, `持锁异常退出: ${abnormal}`);
    // 刷新底部单行极窄 CPU 核小灯（总高 <= 22px）：不占工作台空间，直观呈现各核运行 KSE 或空闲状态。
    this.updateCpuLamps(snap);
  }

  // 增量复用单行极窄 CPU 指示灯，展示每个核当前运行实体号或空闲（悬停可见 PID/模型/世界通道）。
  private updateCpuLamps(snap: ReturnType<Kernel['snapshot']>): void {
    const host = mustEl('v1-cpu-lamps');
    const kseMap = new Map<number, (typeof snap.kses)[number]>();
    for (const k of snap.kses) kseMap.set(k.kseId, k);
    const activeIds = new Set<number>();
    for (const slot of snap.cpuSlots) {
      activeIds.add(slot.cpuId);
      let lamp = this.cpuLampNodes.get(slot.cpuId);
      if (!lamp) {
        lamp = el('span', 'cpu-lamp');
        host.appendChild(lamp);
        this.cpuLampNodes.set(slot.cpuId, lamp);
      }
      const kse = slot.kseId !== null ? kseMap.get(slot.kseId) : undefined;
      const busy = Boolean(kse && kse.state === 'RUNNING');
      const nextCls = busy ? 'cpu-lamp is-busy' : 'cpu-lamp';
      if (lamp.className !== nextCls) lamp.className = nextCls;
      setText(lamp, busy && kse ? `核${slot.cpuId}:#${kse.kseId}` : `核${slot.cpuId}:闲`);
      lamp.title = busy && kse
        ? `CPU ${slot.cpuId}: KSE#${kse.kseId} (PID ${kse.pid} · ${kse.model})`
        : `CPU ${slot.cpuId}: 空闲`;
    }
    for (const [id, node] of this.cpuLampNodes) {
      if (!activeIds.has(id)) {
        node.remove();
        this.cpuLampNodes.delete(id);
      }
    }
  }

  // 更新矩阵图例中的寿命区色块项；按分区 id+颜色+着色口径签名去重，仅在分区结构或口径变化时重建。
  private updateMatrixZoneLegend(zones: readonly ZoneConfig[]): void {
    const sig = zones.map((z) => z.id + z.colorHex).join('|') + '#' + this.matrixColorMode;
    if (sig === this.lifeZoneLegendSig) return;
    this.lifeZoneLegendSig = sig;
    const host = mustEl('matrix-zone-legend');
    host.replaceChildren();
    for (const z of zones) {
      const chip = el('span', 'legend-chip');
      chip.title = `${z.labelName} · ${z.classBucket}`;
      const sw = el('i', 'swatch');
      sw.style.backgroundColor = z.colorHex;
      chip.append(sw, document.createTextNode(this.matrixColorMode === 'usage' ? `${z.shortName}区业务页` : `${z.shortName}区`));
      host.appendChild(chip);
    }
    const note = mustEl('matrix-legend-note');
    if (this.matrixColorMode === 'usage') {
      const infra: Array<[string, string]> = [
        [INFRA_PAGE_COLORS.cache, '页缓存'],
        [INFRA_PAGE_COLORS.kernelBuf, '套接字/内核缓冲'],
        [INFRA_PAGE_COLORS.stack, '栈页'],
      ];
      for (const [hex, text] of infra) {
        const chip = el('span', 'legend-chip');
        const sw = el('i', 'swatch');
        sw.style.backgroundColor = hex;
        chip.append(sw, document.createTextNode(text));
        host.appendChild(chip);
      }
      setText(note, '注：基础设施页（页缓存/套接字/栈）按方案固定落普通回退区、不参与寿命学习，故用中性色单独显示；上方动态份额条仍显示各区账本真实持有页数占比。');
    } else {
      setText(note, '注：当前为纯区归属口径，普通区内的基础设施回退页与业务普通寿命页统一显示为绿色。');
    }
  }

  // 刷新进程/线程树：按过滤词筛选活跃进程、统计锁等待队列、增量更新分组卡片与内部线程行。
  private updateProcessTree(snap: ReturnType<Kernel['snapshot']>): void {
    const filter = mustEl<HTMLInputElement>('proc-filter').value.trim().toLowerCase();
    // 从互斥锁 id（形如 “pid:...”）解析属主 PID，汇总每个进程的锁等待队列长度。
    const mutexWaitByPid = new Map<number, number>();
    for (const m of this.kernel.sync.allMutexes()) {
      const sep = m.mutexId.indexOf(':');
      if (sep <= 0) continue;
      const pid = Number(m.mutexId.slice(0, sep));
      if (Number.isFinite(pid)) mutexWaitByPid.set(pid, (mutexWaitByPid.get(pid) ?? 0) + m.waitQueue.length);
    }

    // 默认只显示未终止进程；有搜索词时按 PID 子串或程序名（忽略大小写）匹配。
    const matched = snap.processes.filter((p) => {
      const isLive = p.state !== 'TERMINATED';
      if (!filter) return isLive;
      return String(p.pid).includes(filter) || p.programName.toLowerCase().includes(filter);
    });
    // 用户进程排前面、内核进程排后面，同组内按 PID 升序；最多展示前 60 个进程组。
    matched.sort((a, b) => {
      const ak = a.isKernelProcess ? 1 : 0;
      const bk = b.isKernelProcess ? 1 : 0;
      return ak - bk || a.pid - b.pid;
    });
    const visible = matched.slice(0, 60);
    const visibleIds = new Set(visible.map((p) => p.pid));

    // 移除已不在可见集合中的进程分组节点与缓存。
    for (const [pid, refs] of this.procGroups) {
      if (!visibleIds.has(pid)) {
        refs.details.remove();
        this.procGroups.delete(pid);
      }
    }

    setText(mustEl('proc-count-label'), `活跃/匹配 ${matched.length} · 显示 ${visible.length}`);
    // 预先把未终止的 KSE 与 UCB 按所属 PID 分桶，避免每个进程都全表扫描。
    const host = mustEl('process-tree');
    const ksesByPid = new Map<number, typeof snap.kses>();
    const ucbsByPid = new Map<number, typeof snap.ucbs>();
    const visiblePidSet = new Set(visible.map((p) => p.pid));
    for (const k of snap.kses) {
      if (k.state === 'TERMINATED' || !visiblePidSet.has(k.pid)) continue;
      const list = ksesByPid.get(k.pid);
      if (list) list.push(k);
      else ksesByPid.set(k.pid, [k]);
    }
    for (const u of snap.ucbs) {
      if (u.state === 'TERMINATED' || !visiblePidSet.has(u.pid)) continue;
      const list = ucbsByPid.get(u.pid);
      if (list) list.push(u);
      else ucbsByPid.set(u.pid, [u]);
    }

    const orderedNodes: HTMLDetailsElement[] = [];
    visible.forEach((p, index) => {
      let refs = this.procGroups.get(p.pid);
      if (!refs) {
        // 新建 <details> 分组骨架：summary 放 PID/名称/状态/元信息，body 放线程行容器。
        const details = el('details', 'proc-group');
        details.dataset.pid = String(p.pid);
        const summary = el('summary');
        const pidText = el('span', 'proc-pid');
        const nameText = el('span', 'proc-name');
        const stateText = el('span', 'state-pill');
        const addBtn = el('button', 'proc-add-thread-btn', '+ 线程');
        addBtn.type = 'button';
        addBtn.dataset.pid = String(p.pid);
        addBtn.title = `向 PID ${p.pid} 自定义添加线程`;
        const delProcBtn = el('button', 'proc-del-btn', '×');
        delProcBtn.type = 'button';
        delProcBtn.dataset.kind = 'proc';
        delProcBtn.dataset.id = String(p.pid);
        delProcBtn.dataset.pid = String(p.pid);
        delProcBtn.title = `终止并删除进程 PID ${p.pid}`;
        const metaText = el('span', 'proc-meta');
        summary.append(pidText, nameText, stateText, addBtn, delProcBtn, metaText);
        const body = el('div', 'thread-lines');
        details.append(summary, body);
        // 默认只自动展开第 1 个非内核用户进程，保持左侧进程树清爽留白。
        const autoOpen = !p.isKernelProcess && index < 1;
        details.open = autoOpen;
        // 用户手动展开/折叠时清空签名缓存，下次刷新按需重算内部列表。
        details.addEventListener('toggle', () => {
          refs!.lastSig = '';
        });
        refs = { details, pidText, nameText, stateText, addBtn, delProcBtn, metaText, body, lastSig: '' };
        this.procGroups.set(p.pid, refs);
      }
      orderedNodes.push(refs.details);
      refs.details.hidden = false;
      refs.addBtn.hidden = p.state === 'TERMINATED';
      // 所有非内核用户进程（含场景进程与自定义进程）均支持点击 × 整进程终止删除；内核守护进程受保护不可误删。
      refs.delProcBtn.hidden = p.isKernelProcess || p.state === 'TERMINATED';

      const kses = ksesByPid.get(p.pid) ?? [];
      const ucbs = ucbsByPid.get(p.pid) ?? [];
      const totalItems = kses.length + ucbs.length;
      const showAll = refs.details.dataset.showAll === '1';
      const showLimit = showAll ? totalItems : Math.min(totalItems, 8);
      // 头部签名包含影响摘要显示的字段；摘要每帧低成本更新，内部列表按完整签名按需重绘。
      const head = `${p.pid}|${p.programName}|${p.state}|${p.mutexHeld.size}|${mutexWaitByPid.get(p.pid) ?? 0}|${refs.details.open}|${showLimit}|${totalItems}`;
      setText(refs.pidText, `PID ${p.pid}`);
      setText(refs.nameText, p.programName);
      refs.stateText.className = `state-pill state-${p.state}`;
      setText(refs.stateText, STATE_TEXT[p.state] ?? p.state);
      const waitCount = mutexWaitByPid.get(p.pid) ?? 0;
      const metaParts = [`KSE ${kses.length}`, `UCB ${ucbs.length}`];
      if (p.mutexHeld.size > 0) metaParts.push(`持锁 ${p.mutexHeld.size}`);
      if (waitCount > 0) metaParts.push(`锁等 ${waitCount}`);
      setText(refs.metaText, metaParts.join(' · '));

      // 折叠状态只更新头部签名即可返回，省去不可见线程行的 DOM 构建。
      if (!refs.details.open) {
        refs.lastSig = head;
        return;
      }
      // 展开状态把前 showLimit 条 KSE/UCB 关键状态字段拼进完整签名，签名不变则直接跳过重绘。
      let sig = head;
      for (let i = 0; i < showLimit; i += 1) {
        if (i < kses.length) {
          const k = kses[i]!;
          sig += `|k${k.kseId}:${k.model}:${k.state}:${k.blockReason ?? ''}:${k.cpuId}:${k.kernelDebtTicks}:${k.worldDriven ? 1 : 0}`;
        } else {
          const u = ucbs[i - kses.length];
          if (u) sig += `|u${u.utid}:${u.model}:${u.state}:${u.blockReason ?? ''}:${u.carrierBlockedCascade ? 1 : 0}:${u.boundKseId}`;
        }
      }
      if (sig === refs.lastSig) return;
      refs.lastSig = sig;

      const nodes: Node[] = [];
      // 构造精简 KSE 行：状态圆点 + 编号 + 模型徽章 + 精简状态/核号（+ 仅非零欠账）。
      const pushKse = (k: (typeof snap.kses)[number]): void => {
        const row = el('div', 'thread-line');
        row.appendChild(el('i', `state-dot dot-${k.state}`));
        row.appendChild(el('span', 'thread-id', `KSE#${k.kseId}`));
        row.appendChild(el('span', `model-badge model-${k.model}`, k.model));
        const stText = k.state === 'BLOCKED'
          ? `阻塞·${blockReasonText(k.blockReason).split(' ')[0]}`
          : k.state === 'RUNNING'
            ? (k.worldDriven ? '运行·世界通道' : `运行 cpu${k.cpuId}`)
            : (STATE_TEXT[k.state] ?? k.state);
        row.appendChild(el('span', 'thread-detail', stText));
        if (k.kernelDebtTicks > 0) row.appendChild(el('span', 'thread-debt', `debt ${k.kernelDebtTicks}`));
        if (k.model !== 'PROCESS_MAIN' && !k.worldDriven) {
          const del = el('button', 'thread-del-btn', '×');
          del.type = 'button';
          del.dataset.kind = 'kse';
          del.dataset.id = String(k.kseId);
          del.dataset.pid = String(p.pid);
          del.title = `终止并删除 KSE#${k.kseId}（${k.model}）`;
          row.appendChild(del);
        }
        nodes.push(row);
      };
      // 构造精简 UCB/Fiber 行：状态圆点 + 编号 + 模型徽章 + 绑定宿主 + 可选阻塞/连带提示 + 删除按钮。
      const pushUcb = (u: (typeof snap.ucbs)[number]): void => {
        const carrier = snap.kses.find((k) => k.kseId === u.boundKseId);
        // 连带判语：标记位为真，或宿主因某 UCB 进入内核阻塞而该 UCB 自身仍是 READY 且非发起者。
        const cascade = u.carrierBlockedCascade || (carrier?.state === 'BLOCKED' && carrier.blockedOnBehalfOfUtid !== null && u.state === 'READY' && u.utid !== carrier.blockedOnBehalfOfUtid);
        const row = el('div', 'thread-line is-ucb');
        row.appendChild(el('i', `state-dot dot-${u.state}`));
        row.appendChild(el('span', 'thread-id', u.model === 'FIBER' ? `Fiber#${u.utid}` : `UCB#${u.utid}`));
        row.appendChild(el('span', `model-badge model-${u.model}`, u.model));
        const stText = u.state === 'BLOCKED'
          ? `→KSE#${u.boundKseId} · ${blockReasonText(u.blockReason).split(' ')[0]}`
          : `→KSE#${u.boundKseId} ${STATE_TEXT[u.state] ?? u.state}`;
        row.appendChild(el('span', 'thread-detail', stText));
        if (cascade) row.appendChild(el('span', 'thread-debt', '连带挂起'));
        const del = el('button', 'thread-del-btn', '×');
        del.type = 'button';
        del.dataset.kind = 'ucb';
        del.dataset.id = String(u.utid);
        del.dataset.pid = String(p.pid);
        del.title = `终止并删除 ${u.model}#${u.utid}`;
        row.appendChild(del);
        nodes.push(row);
      };

      // 先输出 KSE 再输出 UCB，共用 showLimit 上限。
      let emitted = 0;
      for (const k of kses) {
        if (emitted >= showLimit) break;
        pushKse(k);
        emitted += 1;
      }
      for (const u of ucbs) {
        if (emitted >= showLimit) break;
        pushUcb(u);
        emitted += 1;
      }
      // 超出当前显示条数时追加“显示全部”按钮；已展开全部且超过 8 条时提供“收起为前 8 条”按钮。
      if (totalItems > showLimit) {
        const btn = el('button', 'show-all-btn', `显示全部 ${totalItems} 条（当前 ${showLimit}）`);
        btn.type = 'button';
        btn.dataset.pid = String(p.pid);
        btn.dataset.testid = `proc-more-${p.pid}`;
        nodes.push(btn);
      } else if (showAll && totalItems > 8) {
        const btn = el('button', 'show-all-btn', '收起为前 8 条');
        btn.type = 'button';
        btn.dataset.pid = String(p.pid);
        nodes.push(btn);
      }
      refs.body.replaceChildren(...nodes);
    });

    // 检查进程组 DOM 顺序是否已与排序后的可见列表一致，不一致才批量 appendChild 重排。
    let needReorder = false;
    orderedNodes.forEach((node, idx) => {
      if (host.children[idx] !== node) needReorder = true;
    });
    if (needReorder) for (const node of orderedNodes) host.appendChild(node);

    // 空列表提示：区分“搜索无匹配”与“暂无活跃进程”，避免重复插入空态节点。
    if (visible.length === 0) {
      if (!host.querySelector('.tree-empty')) host.appendChild(el('div', 'tree-empty', filter ? '没有匹配过滤条件的进程' : '当前暂无活跃进程（可点击运行或注入激励）'));
    } else {
      host.querySelector('.tree-empty')?.remove();
    }
  }

  // 渲染精简主观决策旁白流：只保留最近 12 条倒序展示，配合留白卡片避免右侧拥挤。
  private updateDecisionList(snap: ReturnType<Kernel['snapshot']>): void {
    const host = mustEl('decision-list');
    const rows = snap.decisionLog.slice(-12).reverse();
    const frag = document.createDocumentFragment();
    for (const row of rows) {
      const item = el('div', 'decision-item');
      const top = el('div', 'decision-top');
      top.appendChild(el('span', 'decision-tick', `t=${row.tick} · PID ${row.pid}`));
      top.appendChild(el('span', `rc-pill rc-${row.reasonCode}`, row.reasonCode));
      top.appendChild(el('span', 'decision-zone', `→ ${row.zoneId}`));
      item.appendChild(top);
      const summaryText = row.reasonText || row.reasonCode;
      const desc = el('div', 'decision-text', summaryText);
      desc.title = summaryText;
      item.appendChild(desc);
      frag.appendChild(item);
    }
    // 先按内容签名去重：最近 12 条决策未变化时不重建 DOM，避免列表高频闪烁和滚动跳动
    const sig = rows.length === 0
      ? '__empty__'
      : rows.map((r) => `${r.tick}:${r.pid}:${r.reasonCode}:${r.zoneId}:${r.reasonText}`).join('|');
    if (sig === this.decisionListSig) return;
    this.decisionListSig = sig;
    if (rows.length === 0) frag.appendChild(el('div', 'tree-empty', '尚无分配决策（运行或单步后实时更新）'));
    host.replaceChildren(frag);
  }

  // 维护寿命上下文下拉框选项：合并当前画像站点与三个预设演示站点，去重排序后按签名决定是否重建。
  private ensureLifeOptions(contexts: readonly ContextDebugInfo[], force = false): void {
    const known = [SITE_S4_FAST, SITE_S4_SLOW, SITE_S6_BIZ];
    const allSites = Array.from(new Set([
      ...contexts.map((c) => c.allocSiteId),
      ...known,
    ])).sort((a, b) => a.localeCompare(b));
    const sig = allSites.join('|');
    if (!force && sig === this.lifeOptionSig) return;
    this.lifeOptionSig = sig;
    const select = mustEl<HTMLSelectElement>('life-context-select');
    // 重建前记住原选中值，重建后尽量恢复原选择（原站点消失则回退自动跟随最新）。
    const prev = this.selectedLifeSite || select.value || '__latest__';
    select.replaceChildren();
    const autoOpt = el('option', '', '跟随最新活跃上下文（自动）');
    autoOpt.value = '__latest__';
    select.appendChild(autoOpt);
    for (const site of allSites) {
      let hint = site;
      if (site === SITE_S4_FAST) hint = `S4 快通道 · ${site}`;
      else if (site === SITE_S4_SLOW) hint = `S4 慢通道 · ${site}`;
      else if (site === SITE_S6_BIZ) hint = `S6 业务相位站点 · ${site}`;
      const opt = el('option', '', hint);
      opt.value = site;
      select.appendChild(opt);
    }
    const values = new Set(Array.from(select.options).map((o) => o.value));
    const target = values.has(prev) ? prev : '__latest__';
    select.value = target;
    this.selectedLifeSite = target;
  }

  // 刷新生命周期推断面板：选定上下文（自动模式按样本活跃度打分取最高者），绘制概率条与滑窗进度。
  private updateLifePanel(snap: ReturnType<Kernel['snapshot']>): void {
    this.ensureLifeOptions(snap.lifeContexts);
    setText(mustEl('life-sample-total'), `画像上下文 ${snap.profiles.trackedContexts} · 闭合 ${snap.profiles.totalLifetimeClosed}`);

    let info: ContextDebugInfo | null = null;
    if (this.selectedLifeSite === '__latest__') {
      // 自动模式：用 windowSamples*10 + totalLifetimeClosed 作为活跃度分数选最具代表性的上下文。
      info = snap.lifeContexts.reduce<ContextDebugInfo | null>((best, cur) => {
        if (!best) return cur;
        const scoreA = best.windowSamples * 10 + best.totalLifetimeClosed;
        const scoreB = cur.windowSamples * 10 + cur.totalLifetimeClosed;
        return scoreB >= scoreA ? cur : best;
      }, null);
      // 刚启动尚无画像上下文时回退查询 S6 业务站点先验信息。
      if (!info) info = this.kernel.policy.getContextDebugInfo(SITE_S6_BIZ, false, this.kernel.tick);
    } else {
      info = snap.lifeContexts.find((c) => c.allocSiteId === this.selectedLifeSite)
        ?? this.kernel.policy.getContextDebugInfo(this.selectedLifeSite, false, this.kernel.tick);
    }
    if (!info) return;

    const est = info.estimate;
    const btText = BEHAVIOR_TAG_TEXT[info.behaviorTag] ?? info.behaviorTag;
    setText(mustEl('life-active-site'), `${this.selectedLifeSite === '__latest__' ? '[跟随] ' : ''}${info.allocSiteId} · ${info.contextKey}`);
    setText(mustEl('life-behavior-badge'), `行为标签: ${btText} (${info.behaviorTag})`);
    // 寿命档位徽章通过类名 life-FAST / life-NORMAL / life-SLOW / life-UNKNOWN 切换配色。
    const classBadge = mustEl('life-class-badge');
    classBadge.className = `life-badge life-${est.lifeClass}`;
    setText(classBadge, `推断标签: ${LIFE_CLASS_TEXT[est.lifeClass] ?? est.lifeClass}`);
    setText(mustEl('life-disk'), permilleDual(info.diskIoBlockedPermille));
    setText(mustEl('life-net'), permilleDual(info.netBlockedPermille));
    setText(mustEl('life-closed'), String(info.totalLifetimeClosed));
    setText(mustEl('life-eff'), `${est.effectiveSamples} / ${permilleToPercent(est.confidencePermille, 0)}`);

    // 快寿命概率条：文本同时显示百分比与原始千分比，条宽按千分比除以 10 得到百分比宽度。
    setText(mustEl('life-p-fast-text'), `${permilleToPercent(est.pFastPermille)} (${est.pFastPermille}‰)`);
    setWidthPercent(mustEl('life-p-fast-bar'), est.pFastPermille / 10);
    // 普通寿命概率条：同理把 pNormalPermille 映射到 0~100% 宽度。
    setText(mustEl('life-p-normal-text'), `${permilleToPercent(est.pNormalPermille)} (${est.pNormalPermille}‰)`);
    setWidthPercent(mustEl('life-p-normal-bar'), est.pNormalPermille / 10);
    // 慢寿命概率条：三条概率之和通常接近 100%。
    setText(mustEl('life-p-slow-text'), `${permilleToPercent(est.pSlowPermille)} (${est.pSlowPermille}‰)`);
    setWidthPercent(mustEl('life-p-slow-bar'), est.pSlowPermille / 10);
    // 滑窗样本填充进度条：当前 windowSamples 占窗口容量 32 的比例。
    setText(mustEl('life-window-text'), `${info.windowSamples} / 32`);
    setWidthPercent(mustEl('life-window-bar'), (info.windowSamples * 100) / 32);
  }

  // 每动画帧回调：仅当本视图激活且未在快进时推进仿真；用时间欠账折算整数 tick，并分频刷新各层 UI。
  renderFrame(ts: number, deltaMs: number, active: boolean): void {
    this.frameNo += 1;
    this.lastFrameTs = ts;
    if (active && !this.ffInProgress) {
      if (this.isRunning) {
        // 帧间隔夹取到 0~100ms 防止切后台回来一次追帧过多；1x 为 60 tick/s 乘当前倍速。
        const rate = BASE_TICKS_PER_SEC * this.speed;
        this.tickDebt += (Math.min(100, Math.max(0, deltaMs)) * rate) / 1000;
        let steps = Math.floor(this.tickDebt);
        // 单帧最多步进 80 tick，扣除已执行步数并保留非整数余量。
        if (steps > 80) steps = 80;
        if (steps >= 1) {
          this.tickDebt = Math.max(0, this.tickDebt - steps);
          this.kernel.step(steps);
        }
      }
      // 运行中约每 95ms 拉取一次快照，暂停时每 450ms 轻刷一次；暂停或弹窗打开时强制刷新全部面板。
      const snapInterval = this.isRunning ? 95 : 450;
      if (ts - this.lastSnapshotTs >= snapInterval || this.currentSnap === null) {
        this.fetchSnapshot(ts, !this.isRunning || this.openModalPfn >= 0);
      }
      // 矩阵画布每帧重绘以保证缩放平移与动效动画流畅。
      this.drawCurrentMatrix(ts);
      // 详情弹窗约每 40 帧额外刷新一次明细内容（外部激励导致的即时刷新另走 refreshNow）。
      if (this.modalRefreshCounter++ % 40 === 0 && this.openModalPfn >= 0) this.populatePageModal();
    }
  }

  // 导出全景工作台 CSV：先强制拉取最新快照，再拼装配置、全局指标、物理区份额与 CPU 核占用四段表格。
  async exportWorkbenchCsv(): Promise<SaveOutcome> {
    this.refreshNow();
    const snap = this.currentSnap;
    if (!snap) throw new Error('快照尚未就绪');
    // 第一段：标题与场景/内核静态配置摘要。
    const rows: Array<Array<string | number | boolean>> = [
      ['SimOS 全景仿真工作台导出', '值'],
      ['scenarioId', snap.config.scenarioId ?? ''],
      ['rootSeed', snap.config.rootSeed],
      ['policyGroup', snap.config.policyGroup],
      ['kConfig', snap.config.kConfig],
      ['cpuCount', snap.config.cpuCount],
      ['schedulerAlgorithm', snap.config.schedulerAlgorithm],
      ['layoutMode', snap.memory.layoutMode],
      ['tick', snap.tick],
      [],
      ['全局指标字段', '当前值'],
    ];
    // 第二段：全部数值型指标按键名字典序逐行输出，保证跨机导出顺序稳定。
    const metricsObj = snap.metrics as unknown as Record<string, number>;
    for (const key of Object.keys(metricsObj).sort()) {
      rows.push([key, metricsObj[key] ?? 0]);
    }
    // 第三段：物理区份额表；GLOBAL_POOL 无分区汇总时补一行全局混放占用。
    rows.push([], ['物理区份额', 'ownedCount', 'privateFreeCount', 'infrastructureInUseCount', 'slabPageCount', 'retainedPermille']);
    if (snap.zoneSummaries.length === 0) {
      rows.push(['GLOBAL_POOL 全局混放占用', snap.memory.zoneIndex.length - snap.memory.freePoolFrames, '', '', '', '']);
    } else {
      for (const z of snap.zoneSummaries) {
        rows.push([z.zoneId, z.ownedCount, z.privateFreeCount ?? '', z.infrastructureInUseCount ?? '', z.slabPageCount, z.retainedPermille]);
      }
    }
    // 第四段：FreePool 行与每个虚拟核的 KSE 占用情况；开头加 UTF-8 BOM 便于 Excel 识别中文。
    rows.push(['FreePool', snap.memory.freePoolFrames, '', '', '', ''], [], ['CPU 核', 'KSE_ID', 'label']);
    for (const c of snap.cpuSlots) rows.push([c.cpuId, c.kseId ?? '', c.label]);
    const content = '\uFEFF' + buildCsv(rows);
    return saveTextContent({
      defaultName: `simos_workbench_${snap.config.scenarioId}_${snap.config.policyGroup}_tick${snap.tick}.csv`,
      content,
      filters: [{ name: 'CSV 表格', extensions: ['csv'] }],
      filterName: 'CSV 表格',
      extensions: ['csv'],
    });
  }

  // 导出当前内核配置为格式化 JSON（缩进 2 空格），文件名包含场景与种子。
  async exportConfigJson(): Promise<SaveOutcome> {
    const content = JSON.stringify(this.kernel.getConfig(), null, 2);
    return saveTextContent({
      defaultName: `simos_config_${this.kernel.getConfig().scenarioId ?? 'CUSTOM'}_seed${this.kernel.getConfig().rootSeed}.json`,
      content,
      filters: [{ name: 'JSON 配置', extensions: ['json'] }],
      filterName: 'JSON 配置',
      extensions: ['json'],
    });
  }

  getShareLayoutMode(): RenderLike['layoutMode'] {
    return this.currentSnap?.memory.layoutMode ?? 'ZONES';
  }

  lastShareSignature(): string {
    return this.lastShareSig;
  }

  // 打开“自定义添加进程/线程”弹窗：动态填充当前存活进程清单，顶部“+ 进程”默认预选新建，行内“+ 线程”预选对应 PID。
  private openAddThreadModal(presetTarget?: number | 'new_process'): void {
    const snap = this.currentSnap ?? this.kernel.snapshot();
    const pidSelect = mustEl<HTMLSelectElement>('add-thread-pid');
    const aliveProcs = snap.processes.filter((p) => p.state !== 'TERMINATED');
    const options = aliveProcs.map((p) => {
      const opt = el('option', '', `PID ${p.pid} · ${p.programName}${p.isKernelProcess ? '（内核）' : ''}`);
      opt.value = String(p.pid);
      return opt;
    });
    const newOpt = el('option', '', '+ 新建独立用户进程并添加');
    newOpt.value = 'new_process';
    options.push(newOpt);
    pidSelect.replaceChildren(...options);

    if (presetTarget === 'new_process') {
      pidSelect.value = 'new_process';
    } else if (typeof presetTarget === 'number' && aliveProcs.some((p) => p.pid === presetTarget)) {
      pidSelect.value = String(presetTarget);
    } else {
      const firstUser = aliveProcs.find((p) => !p.isKernelProcess) ?? aliveProcs[0];
      pidSelect.value = firstUser ? String(firstUser.pid) : 'new_process';
    }

    this.syncAddThreadModalFields();
    mustEl('add-thread-modal').hidden = false;
  }

  // 根据选中的目标进程和线程模型，联动显示“新建进程名”与“绑定载体 KSE”控件并刷新栈片预估提示。
  private syncAddThreadModalFields(): void {
    const pidRaw = mustEl<HTMLSelectElement>('add-thread-pid').value;
    const isNewProc = pidRaw === 'new_process';
    mustEl('add-thread-proc-name-field').hidden = !isNewProc;

    const model = mustEl<HTMLSelectElement>('add-thread-model').value as CustomThreadModel;
    const needsCarrier = model === 'ULT' || model === 'FIBER';
    const carrierField = mustEl('add-thread-carrier-field');
    const carrierSelect = mustEl<HTMLSelectElement>('add-thread-carrier');

    if (!needsCarrier || isNewProc) {
      carrierField.hidden = true;
      carrierSelect.innerHTML = isNewProc ? '<option value="auto">自动绑定新建进程主 KSE</option>' : '';
    } else {
      const pid = Number.parseInt(pidRaw, 10);
      const snap = this.currentSnap ?? this.kernel.snapshot();
      const kses = snap.kses.filter((k) => k.pid === pid && k.state !== 'TERMINATED');
      carrierField.hidden = false;
      carrierSelect.innerHTML = kses.length > 0
        ? kses.map((k) => `<option value="${k.kseId}">KSE#${k.kseId} · ${k.model}</option>`).join('')
        : '<option value="-1">暂无存活载体 KSE</option>';
    }
    this.updateAddThreadHint();
  }

  // 实时计算并展示即将创建的线程栈片开销与调度特性提示。
  private updateAddThreadHint(): void {
    const pidRaw = mustEl<HTMLSelectElement>('add-thread-pid').value;
    const isNewProc = pidRaw === 'new_process';
    const model = mustEl<HTMLSelectElement>('add-thread-model').value as CustomThreadModel;
    const rawCount = Number.parseInt(mustEl<HTMLInputElement>('add-thread-count').value, 10);
    const count = Number.isFinite(rawCount) ? Math.max(1, Math.min(64, rawCount)) : 1;
    const frames = estimateStackFrames(model, count, isNewProc);
    const hint = mustEl('add-thread-hint');
    hint.dataset.state = 'info';
    const targetDesc = isNewProc ? '新建用户进程' : `PID ${pidRaw}`;
    setText(
      hint,
      `将向 ${targetDesc} 添加 ${count} 个 ${model} 线程；预计占用约 ${frames} 片物理栈帧（若物理片紧缺，超出部分将自动进入重试队列）。`,
    );
  }

  // 提交“自定义添加线程”表单：调用 spawnCustomThreads 批量创建，并自动展开对应进程树节点。
  private submitAddThreadForm(): void {
    const pidRaw = mustEl<HTMLSelectElement>('add-thread-pid').value;
    const isNewProc = pidRaw === 'new_process';
    const target = isNewProc ? 'new_process' : Number.parseInt(pidRaw, 10);
    const programName = mustEl<HTMLInputElement>('add-thread-proc-name').value;
    const model = mustEl<HTMLSelectElement>('add-thread-model').value as CustomThreadModel;
    const rawCount = Number.parseInt(mustEl<HTMLInputElement>('add-thread-count').value, 10);
    const count = Number.isFinite(rawCount) ? Math.max(1, Math.min(64, rawCount)) : 1;
    mustEl<HTMLInputElement>('add-thread-count').value = String(count);
    const scriptFunc = mustEl<HTMLSelectElement>('add-thread-script').value;
    const carrierRaw = Number.parseInt(mustEl<HTMLSelectElement>('add-thread-carrier').value, 10);
    const carrierKseId = Number.isFinite(carrierRaw) && carrierRaw >= 0 ? carrierRaw : undefined;

    const result = spawnCustomThreads(this.kernel, {
      target,
      programName,
      model,
      count,
      scriptFunc,
      carrierKseId,
    });

    if (result.error) {
      const hint = mustEl('add-thread-hint');
      hint.dataset.state = 'warning';
      setText(hint, result.error);
      return;
    }

    mustEl('add-thread-modal').hidden = true;
    // 先清掉旧快照后刷新，随后自动展开刚添加线程的宿主进程并显示全部明细行，方便立刻核对新增线程。
    this.refreshNow();
    const refs = this.procGroups.get(result.targetPid);
    if (refs) {
      refs.details.open = true;
      refs.details.dataset.showAll = '1';
      refs.lastSig = '';
      if (this.currentSnap) this.updateProcessTree(this.currentSnap);
    }

    const msg = result.queuedCount > 0
      ? `PID ${result.targetPid} 已添加 ${result.createdCount} 个 ${result.model}，另有 ${result.queuedCount} 个因栈片紧缺进入重试队列`
      : `已向 ${result.createdNewProcess ? '新建 ' : ''}PID ${result.targetPid} 添加 ${result.createdCount} 个 ${result.model}（${scriptFunc}）`;
    showGlobalToast(msg, result.queuedCount > 0 ? 'warning' : 'success');
  }

  // 删除左侧树中的单个 KSE / UCB 线程或整棵自定义进程，立即回收物理栈/资源并刷新视图。
  private deleteThreadOrProcess(kind: 'kse' | 'ucb' | 'proc', id: number, pid?: number): void {
    if (kind === 'kse') {
      this.kernel.terminateKse(id);
      showGlobalToast(`已终止并删除线程 KSE#${id}`, 'info');
    } else if (kind === 'ucb') {
      this.kernel.terminateUcb(id);
      showGlobalToast(`已终止并删除用户线程 UCB#${id}`, 'info');
    } else {
      const snap = this.kernel.snapshot();
      const aliveKses = snap.kses.filter((k) => k.pid === id && k.state !== 'TERMINATED');
      for (const k of aliveKses) {
        this.kernel.terminateKse(k.kseId);
      }
      showGlobalToast(`已终止并移除进程 PID ${id}`, 'info');
    }
    if (pid !== undefined) {
      const refs = this.procGroups.get(pid);
      if (refs) refs.lastSig = '';
    }
    this.refreshNow();
  }
}
