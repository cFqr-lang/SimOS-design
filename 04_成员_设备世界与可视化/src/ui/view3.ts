import { Kernel } from '../../../01_组长_架构与内核/src/core/kernel';
import type { MetricsSnapshot } from '../../../01_组长_架构与内核/src/core/types';
import { UI_POLICY_GROUP_IDS, getPolicyPreset } from '../../../03_成员_内存管理与寿命策略/src/core/policy';
import { SCENARIO_IDS } from '../world/scenario_types';
import type { ScenarioId } from '../world/scenario_types';
import { buildScenarioPlan, getScenarioName } from '../world/scenarios';
import * as echarts from 'echarts/core';
import type { ECharts, EChartsCoreOption } from 'echarts/core';
import { LineChart } from 'echarts/charts';
import { GridComponent, LegendComponent, LegendScrollComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import {
  PAGE_REPLACEMENT_POLICIES, isOfflinePageReplacementPolicy, simulatePageReplacement,
  type PageReplacementPolicy, type PageReplacementResult,
} from '../../../03_成员_内存管理与寿命策略/src/core/memory';
import { drawMatrix } from './matrixCanvas';
import {
  buildCsv, el, mustEl, saveTextContent, setText, showGlobalToast,
} from './native_api';
import type { SaveOutcome } from './native_api';

// 按需注册 ECharts 折线图、直角坐标系、提示框、可滚动图例与 Canvas 渲染器，显著缩减前端打包体积
echarts.use([LineChart, GridComponent, TooltipComponent, LegendComponent, LegendScrollComponent, CanvasRenderer]);

// 单个时间序列采样点结构：记录同一 tick 下左右两侧用于四张曲线图的核心指标原始数值
interface CompareSample {
  tick: number;
  leftFree: number;
  rightFree: number;
  leftRetained: number;
  rightRetained: number;
  leftAdmission: number;
  rightAdmission: number;
  leftOom: number;
  rightOom: number;
  leftCompleted: number;
  rightCompleted: number;
  leftSlab: number;
  rightSlab: number;
}

// 对比表指标行定义结构：声明行键名、中文标签、取值函数（free 为可选实时余量，禁止用 || 吞掉 0 值）、显示格式函数与差值格式函数
interface MetricRowDef {
  key: string;
  label: string;
  value: (m: MetricsSnapshot, free?: number) => number;
  format: (v: number) => string;
  formatDiff?: (d: number) => string;
}

// 曲线配色板（浅底高对比度）：左基准橙、右基准蓝、辅助序列紫与绿；任意同一张图内各序列颜色严格互不相同
const CHART_COLORS = {
  orange: '#D97706',
  blue: '#0284C7',
  purple: '#7C3AED',
  green: '#059669',
} as const;
const DURATION_TICKS = 20000;
const SAMPLE_STEP = 25;
const MAX_SAMPLES = 1000;

// 对比表 12 行指标定义：每行声明取值函数、左/右显示格式化函数以及差值（右-左）格式化函数
// 百分比类千分比字段的差值格式化：+0.00 个百分点（避免与整数差值混淆）
const permilleDiff = (d: number): string => `${d >= 0 ? '+' : ''}${(d / 10).toFixed(2)} 个百分点`;
const permilleFmt = (v: number): string => `${(v / 10).toFixed(1)}% (${Math.round(v)}‰)`;

// 实时对比表指标全集（20 项，全部取自 MetricsSnapshot 真实字段；行 ID v3-row-<key> 与导出 CSV 同步生成）
// 标签后缀标明方向：↑ 越高越好、↓ 越低越好；切换对照组时按左/右所属指标理解，不单凭方向判定优劣。
const METRIC_ROWS: readonly MetricRowDef[] = [
  // 用空值合并 ?? 严格区分 undefined 与合法数值 0，避免公共池真正耗尽到 0 时退回旧值掩盖归零瞬间
  { key: 'freePoolFrames', label: 'FreePool 剩余片（瞬时）', value: (m, free) => free ?? m.freePoolFrames, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'avgFreePoolPermille', label: '时间平均 FreePool 水位（越高空闲余量越足 ↑）', value: (m) => m.avgFreePoolPermille, format: permilleFmt, formatDiff: permilleDiff },
  { key: 'poolEmptyTimePermille', label: '公共池耗尽时间占比（G3 空闲在私有池，不计入公共池 ↓）', value: (m) => m.poolEmptyTimePermille, format: permilleFmt, formatDiff: permilleDiff },
  { key: 'admissionRatePermille', label: '准入率 admissionRatePermille（越高越好 ↑）', value: (m) => m.admissionRatePermille, format: permilleFmt, formatDiff: permilleDiff },
  { key: 'initialStarveCount', label: '初始饥饿次数 initialStarveCount（越低越好 ↓）', value: (m) => m.initialStarveCount, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'oomRejectCount', label: '累计 OOM 拒绝 oomRejectCount（越低越好 ↓）', value: (m) => m.oomRejectCount, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'blocksFreedCount', label: '正常释放块数 blocksFreedCount（配对吞吐基准）', value: (m) => m.blocksFreedCount, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'completedTaskCount', label: '完成任务数 / 完成批次（配对吞吐基准）', value: (m) => m.completedTaskCount, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'retainedPagePermille', label: '半满滞留页比例 retainedPagePermille（越低越好 ↓）', value: (m) => m.retainedPagePermille, format: permilleFmt, formatDiff: permilleDiff },
  { key: 'meanStrandedBytes', label: '时间平均滞留字节 meanStrandedBytes（越低越好 ↓）', value: (m) => m.meanStrandedBytes, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(Math.round(d)) },
  { key: 'strandedWastePermille', label: '时间平均滞留浪费占比 strandedWastePermille（↓）', value: (m) => m.strandedWastePermille, format: permilleFmt, formatDiff: permilleDiff },
  { key: 'sizeRoundingWasteBytes', label: '期末尺寸档取整浪费字节（越低越好 ↓）', value: (m) => m.sizeRoundingWasteBytes, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(Math.round(d)) },
  { key: 'strandedByteTicksPerFreedBlock', label: '单位释放块滞留代价（字节·tick，越低越好 ↓）', value: (m) => m.strandedByteTicksPerFreedBlock, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(Math.round(d)) },
  { key: 'slabPagesRecycled', label: 'Slab 整片归还次数 slabPagesRecycled（周转，越高越好 ↑）', value: (m) => m.slabPagesRecycled, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'pageRecycleCount', label: '物理片归还公共池次数 pageRecycleCount', value: (m) => m.pageRecycleCount, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'movedSlots', label: '合并腾空搬移槽数 movedSlots（搬移越少越省 ↓）', value: (m) => m.movedSlots, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'compactCpuTicksSpent', label: '整理 CPU 成本 compactCpuTicksSpent（↓）', value: (m) => m.compactCpuTicksSpent, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'contextSwitchCount', label: '内核切换次数 contextSwitchCount', value: (m) => m.contextSwitchCount, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'ultSwitchCount', label: '用户态切换次数 ultSwitchCount', value: (m) => m.ultSwitchCount, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
  { key: 'spawnPendingAtEnd', label: '期末未派生完成请求数 spawnPendingAtEnd（↓）', value: (m) => m.spawnPendingAtEnd, format: (v) => String(Math.round(v)), formatDiff: (d) => signedInt(d) },
];

// 带符号整数格式化：先四舍五入消除浮点尾差，正数补 + 号，负数与 0 直接转字符串
function signedInt(v: number): string {
  const n = Math.round(v);
  return n > 0 ? `+${n}` : String(n);
}

// 生成策略下拉框的选项 HTML：value 保持完整策略组编号；教学基线与先知参考附加可见说明后缀防与正式方案混读
function policyOptionsHtml(): string {
  return UI_POLICY_GROUP_IDS.map((id) => {
    const p = getPolicyPreset(id);
    let suffix = '';
    if (p.groupId === 'C1_NF' || p.groupId === 'C2_WF' || p.groupId === 'C3_QF') {
      suffix = '（教学基线·不计入77局矩阵）';
    } else if (p.groupId === 'G5_ORACLE') {
      suffix = '（离线先知参考）';
    }
    return `<option value="${p.groupId}" title="${p.label}">${p.shortLabel} · ${p.groupId}${suffix}</option>`;
  }).join('');
}

// 生成场景下拉框显示文字：剥掉名称开头重复的编号与前导冒号空格后，拼成“编号 名称”格式
function scenarioLabel(id: ScenarioId): string {
  const raw = getScenarioName(id);
  const rest = raw.startsWith(id) ? raw.slice(id.length).replace(/^[：:\s]+/, '') : raw;
  return `${id} ${rest || raw}`;
}

// 视图三精简骨架：单行对比工具栏 + 左右迷你矩阵卡 + 标签切换（曲线图 / 12 项对比表）；
// 策略与场景种子配置收纳到 #v3-settings-modal 弹窗中。
export const VIEW3_HTML = `
  <div class="v3-toolbar panel">
    <span id="v3-cfg-summary" class="cfg-summary-pill mono">G1_FF vs G4_OURS · S2 · seed=42</span>
    <button id="btn-open-v3-settings" type="button" class="primary">⚙ 对比设置</button>
    <button id="btn-swap" data-testid="btn-swap">⇄ 互换</button>
    <span class="toolbar-sep"></span>
    <button id="btn-v3-run" data-testid="btn-v3-run">⏸ 暂停</button>
    <button id="btn-v3-step" data-testid="btn-v3-step">⏭ 单步 100</button>
    <button id="btn-export-csv" data-testid="btn-export-csv" class="primary">导出 CSV</button>
    <span id="v3-export-status" class="muted" style="font-size:11px;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></span>
    <span class="clock-chip" id="v3-progress">tick <strong id="v3-tick">0</strong> / ${DURATION_TICKS}</span>
  </div>

  <div class="view-scroll">
    <div class="v3-matrices-grid">
      <section class="panel v3-matrix-card" id="v3-left-card">
        <div class="v3-mini-wrap">
          <canvas id="v3-left-matrix" data-testid="v3-left-matrix" width="136" height="136" style="width:136px;height:136px"></canvas>
        </div>
        <div class="v3-mini-info">
          <div class="v3-mini-title" id="v3-left-title">左侧 G1_FF</div>
          <div class="v3-mini-sub" id="v3-left-sub">—</div>
        </div>
      </section>
      <section class="panel v3-matrix-card" id="v3-right-card">
        <div class="v3-mini-wrap">
          <canvas id="v3-right-matrix" data-testid="v3-right-matrix" width="136" height="136" style="width:136px;height:136px"></canvas>
        </div>
        <div class="v3-mini-info">
          <div class="v3-mini-title" id="v3-right-title">右侧 G4_OURS</div>
          <div class="v3-mini-sub" id="v3-right-sub">—</div>
        </div>
      </section>
    </div>

    <div class="panel v3-main-panel">
      <div class="panel-header compact">
        <div class="subtab-bar inline">
          <button id="tab-v3-charts" type="button" class="subtab-btn active">实时对比曲线（4 图）</button>
          <button id="tab-v3-table" type="button" class="subtab-btn">指标对比明细表（20 项）</button>
          <button id="tab-v3-replacement" type="button" class="subtab-btn">③ 页置换六算法实验室</button>
        </div>
        <span class="muted" style="font-size:11px">点击图例可显隐曲线 · 严格同源整数 tick</span>
      </div>

      <div id="v3-pane-charts" class="v3-charts-grid">
        <section class="panel chart-card">
          <div class="panel-header compact"><h2>① FreePool 剩余片数曲线</h2><span class="muted" style="font-size:11px">0~4096 片（G3 空闲在各区私有池）</span></div>
          <div class="chart-canvas-wrap"><div id="v3-chart-1" data-testid="v3-chart-1" class="echarts-host"></div></div>
          <div id="v3-legend-1" class="chart-legend"></div>
        </section>
        <section class="panel chart-card">
          <div class="panel-header compact"><h2>② 半满滞留率 & 准入率</h2><span class="muted" style="font-size:11px">实线=准入 · 虚线=半满</span></div>
          <div class="chart-canvas-wrap"><div id="v3-chart-2" data-testid="v3-chart-2" class="echarts-host"></div></div>
          <div id="v3-legend-2" class="chart-legend"></div>
        </section>
        <section class="panel chart-card">
          <div class="panel-header compact"><h2>③ OOM 拒绝 & 完成批次数</h2><span class="muted" style="font-size:11px">左轴 OOM / 右轴完成</span></div>
          <div class="chart-canvas-wrap"><div id="v3-chart-3" data-testid="v3-chart-3" class="echarts-host"></div></div>
          <div id="v3-legend-3" class="chart-legend"></div>
        </section>
        <section class="panel chart-card">
          <div class="panel-header compact"><h2>④ Slab 整片归还次数</h2><span class="muted" style="font-size:11px">slabPagesRecycled</span></div>
          <div class="chart-canvas-wrap"><div id="v3-chart-4" data-testid="v3-chart-4" class="echarts-host"></div></div>
          <div id="v3-legend-4" class="chart-legend"></div>
        </section>
      </div>

      <div id="v3-pane-table" class="v3-table-card" hidden>
        <div class="table-wrap">
          <table class="data-table" id="v3-compare-table" data-testid="v3-compare-table">
            <thead>
              <tr>
                <th>指标</th>
                <th id="v3-th-left">左侧</th>
                <th id="v3-th-right">右侧</th>
                <th>差值（右-左）</th>
                <th>相对变化 %</th>
              </tr>
            </thead>
            <tbody id="v3-table-body"></tbody>
          </table>
        </div>
      </div>

      <!-- 纯离线经典页置换六算法对比实验子页（X-03-01 教学可视化模块，绝不接入在线 Kernel 分配路由） -->
      <div id="v3-pane-replacement" class="pr-lab-pane" hidden>
        <div class="pr-controls">
          <span class="tag-badge" title="仅用于经典算法教学演示，不参与 Kernel 在线选区">纯离线教学实验 · OPT 仅作理论下界参考</span>
          <label class="cfg-item">预设序列
            <select id="pr-preset-select" aria-label="预设页引用串">
              <option value="1,2,3,4,1,2,5,1,2,3,4,5">教材经典（12 步）</option>
              <option value="7,0,1,2,0,3,0,4,2,3,0,3,2,1,2,0,1,7,0,1">局部性基准（20 步）</option>
              <option value="1,2,3,4,1,2,5,1,2,3,4,5" data-frames="4">Belady 异常验证（4 框）</option>
            </select>
          </label>
          <label class="cfg-item pr-seq-label">引用串
            <input id="pr-seq-input" type="text" value="1,2,3,4,1,2,5,1,2,3,4,5" aria-label="自定义页号序列" />
          </label>
          <label class="cfg-item">物理框数
            <input id="pr-frames-input" type="number" min="1" max="16" value="3" aria-label="物理页框数" />
          </label>
          <button id="btn-pr-run" type="button" class="primary">▶ 运行六算法对比</button>
          <label class="cfg-item" style="margin-left:auto">查看逐步轨迹
            <select id="pr-trace-policy" aria-label="选择展示逐步轨迹的算法">
              <option value="LRU">LRU（最近最久未用）</option>
              <option value="CLOCK">CLOCK（二次机会时钟）</option>
              <option value="FIFO">FIFO（先进先出）</option>
              <option value="LFU">LFU（最少访问频次）</option>
              <option value="MFU">MFU（最多访问频次）</option>
              <option value="OPT">OPT（离线最优参考）</option>
            </select>
          </label>
        </div>

        <div class="pr-grids">
          <section class="panel pr-card">
            <div class="panel-header compact">
              <h2>六算法命中率与缺页次数对比</h2>
              <span id="pr-summary-meta" class="muted" style="font-size:11px">—</span>
            </div>
            <div class="table-wrap">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>算法</th>
                    <th>属性</th>
                    <th>命中</th>
                    <th>缺页</th>
                    <th>换出</th>
                    <th>缺页率</th>
                    <th>命中率</th>
                  </tr>
                </thead>
                <tbody id="pr-summary-body"></tbody>
              </table>
            </div>
          </section>

          <section class="panel pr-card">
            <div class="panel-header compact">
              <h2 id="pr-trace-title">逐步装入与淘汰轨迹</h2>
              <span class="muted" style="font-size:11px">点击左侧算法行也可切换轨迹</span>
            </div>
            <div class="table-wrap">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>步</th>
                    <th>页号</th>
                    <th>结果</th>
                    <th>淘汰页</th>
                    <th>驻留物理框内容</th>
                  </tr>
                </thead>
                <tbody id="pr-trace-body"></tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    </div>
  </div>

  <!-- 视图三对比参数设置弹窗 -->
  <div id="v3-settings-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="v3-settings-title" hidden>
    <div class="modal-card settings-modal-card">
      <div class="modal-header">
        <h3 id="v3-settings-title">对比实验参数设置</h3>
        <button id="btn-close-v3-settings" class="modal-close" type="button" aria-label="关闭对比设置">×</button>
      </div>
      <div class="modal-body">
        <div class="settings-grid">
          <label class="settings-field">
            <span>左实例策略</span>
            <select id="view3-left-policy" data-testid="view3-left-policy" aria-label="左侧对比策略">${policyOptionsHtml()}</select>
          </label>
          <label class="settings-field">
            <span>右实例策略</span>
            <select id="view3-right-policy" data-testid="view3-right-policy" aria-label="右侧对比策略">${policyOptionsHtml()}</select>
          </label>
          <label class="settings-field">
            <span>对比场景</span>
            <select id="view3-scenario" data-testid="view3-scenario" aria-label="视图三对比场景">
              ${SCENARIO_IDS.map((id) => `<option value="${id}">${scenarioLabel(id)}</option>`).join('')}
            </select>
          </label>
          <label class="settings-field">
            <span>随机种子</span>
            <input id="view3-seed" data-testid="view3-seed" type="number" min="0" step="1" value="42" aria-label="视图三随机种子" />
          </label>
        </div>
        <div class="modal-footer-actions">
          <button id="btn-v3-reset" data-testid="btn-v3-reset">加载并复位</button>
          <button id="btn-done-v3-settings" type="button" class="primary">完成</button>
        </div>
      </div>
    </div>
  </div>
`;

export class CompareView {
  leftKernel!: Kernel;
  rightKernel!: Kernel;
  // 当前对比场景编号（默认 S2）、随机种子（默认 42）与本次计划允许运行的总 tick 时长
  private scenarioId: ScenarioId = 'S2';
  private seed = 42;
  private durationTicks = DURATION_TICKS;
  // 自动对比运行开关与帧步进时间欠账累加器（单位：折算后的 tick）
  private v3Running = true;
  private tickDebt = 0;
  // 历史时间序列采样数组与上次采样所在 tick（初始取极小负数保证 t=0 采样必被记录）
  private samples: CompareSample[] = [];
  private lastSampleTick = -10000;
  // 帧计数器与上次刷新指标面板、图表的时间戳（初始负值确保首帧立即刷新一次）
  private frameNo = 0;
  private lastUiTs = -10000;
  private lastChartTs = -10000;
  // 缓存对比表每行的四个数据单元格引用与图例数值文本节点引用，避免每次刷新重复查询 DOM
  private tableRowNodes = new Map<string, { left: HTMLElement; right: HTMLElement; diff: HTMLElement; rel: HTMLElement }>();
  private legendNodes = new Map<string, { value: HTMLElement; base: string }>();
  // ECharts 实例缓存（四张图各一个）与下次绘制是否强制全量重置标志（全量重置才清空图例显隐状态）
  private charts: ECharts[] = [];
  private chartsResizeObserver: ResizeObserver | null = null;
  private resizeRafId = 0;
  private chartsNeedFullReset = true;
  // 离线页置换六算法实验室最近一次计算结果缓存，方便在算法行间快速切换轨迹
  private lastPrResults: PageReplacementResult[] = [];

  constructor(readonly root: HTMLElement) {
    // 注入模板并设定默认对比组合：左 G1_FF（首次适应全局混放）对右 G4_OURS（寿命感知），场景 S2
    root.innerHTML = VIEW3_HTML;
    mustEl<HTMLSelectElement>('view3-left-policy').value = 'G1_FF';
    mustEl<HTMLSelectElement>('view3-right-policy').value = 'G4_OURS';
    mustEl<HTMLSelectElement>('view3-scenario').value = 'S2';
    // 依次构建指标表骨架、绑定工具栏交互事件、首次计算离线页置换卡片，并立即装载默认对比双实例
    this.buildTableSkeleton();
    this.bindEvents();
    this.runPageReplacementLab();
    this.reloadCompare(true);
  }

  // 按 METRIC_ROWS 一次性创建对比表全部指标行骨架，缓存四个数据单元格节点以便后续只改文本不重排 DOM
  private buildTableSkeleton(): void {
    const tbody = mustEl('v3-table-body');
    for (const def of METRIC_ROWS) {
      const tr = el('tr');
      tr.id = `v3-row-${def.key}`;
      tr.dataset.metricKey = def.key;
      tr.appendChild(el('td', '', def.label));
      const left = el('td', 'mono');
      const right = el('td', 'mono');
      const diff = el('td', 'mono');
      const rel = el('td', 'mono');
      // 为左值、右值、差值、相对变化四个单元格分配规则 id，挂入行尾并登记到节点缓存 Map
      left.id = `v3-${def.key}-left`;
      right.id = `v3-${def.key}-right`;
      diff.id = `v3-${def.key}-diff`;
      rel.id = `v3-${def.key}-rel`;
      tr.append(left, right, diff, rel);
      tbody.appendChild(tr);
      this.tableRowNodes.set(def.key, { left, right, diff, rel });
    }
  }

  private bindEvents(): void {
    // 左策略或右策略下拉框发生变更：立即按新策略组合重新加载同场景同种子的双实例
    const policyIds = ['view3-left-policy', 'view3-right-policy'];
    for (const id of policyIds) {
      mustEl<HTMLSelectElement>(id).addEventListener('change', () => this.reloadCompare());
    }
    // 场景下拉框变更：按新场景重新生成外部到达计划 ScenarioPlan 并复位双实例
    mustEl<HTMLSelectElement>('view3-scenario').addEventListener('change', () => {
      this.reloadCompare();
    });
    // 随机种子输入框变更（失焦或回车确认）：按新种子重新生成计划并复位双实例
    mustEl<HTMLInputElement>('view3-seed').addEventListener('change', () => {
      this.reloadCompare();
    });
    // 点击“互换左右”：交换左右策略下拉框的值后重新加载同一 ScenarioPlan，并弹出互换结果提示
    mustEl<HTMLButtonElement>('btn-swap').addEventListener('click', () => {
      const l = mustEl<HTMLSelectElement>('view3-left-policy');
      const r = mustEl<HTMLSelectElement>('view3-right-policy');
      const tmp = l.value;
      l.value = r.value;
      r.value = tmp;
      this.reloadCompare();
      showGlobalToast(`已互换左右策略并重新加载同一 ScenarioPlan：左 ${l.value} / 右 ${r.value}`, 'info');
    });
    // 点击“加载并复位”：按当前工具栏配置重置双实例并清空历史采样曲线
    mustEl<HTMLButtonElement>('btn-v3-reset').addEventListener('click', () => {
      this.reloadCompare();
      showGlobalToast('双实例已按相同 ScenarioPlan 复位加载', 'success');
    });
    // 点击运行/暂停按钮：若已跑到终点且处于暂停态则重新加载从头运行；否则仅翻转运行/暂停开关
    mustEl<HTMLButtonElement>('btn-v3-run').addEventListener('click', () => {
      if (this.leftKernel.tick >= this.durationTicks && !this.v3Running) {
        this.reloadCompare();
        return;
      }
      this.v3Running = !this.v3Running;
      this.updateRunButton();
    });
    // 点击“单步 100 tick”：左右同步推进 100 tick 并强制记录采样，随后立即刷新全部面板与四张曲线图
    mustEl<HTMLButtonElement>('btn-v3-step').addEventListener('click', () => {
      this.stepBoth(100, true);
      this.refreshAllPanels(true);
    });
    // 点击“导出实验 CSV”：异步执行导出并显示结果反馈；若 Promise 拒绝则更新状态栏并弹警告 Toast
    mustEl<HTMLButtonElement>('btn-export-csv').addEventListener('click', () => {
      void this.exportCompareCsv().then((res) => this.showExportFeedback(res)).catch((err) => {
        const msg = `导出失败：${err instanceof Error ? err.message : String(err)}`;
        setText(mustEl('v3-export-status'), msg);
        showGlobalToast(msg, 'warning');
      });
    });

    // 对比设置弹窗开关
    const v3Modal = mustEl('v3-settings-modal');
    mustEl('btn-open-v3-settings').addEventListener('click', () => { v3Modal.hidden = false; });
    mustEl('btn-close-v3-settings').addEventListener('click', () => { v3Modal.hidden = true; });
    mustEl('btn-done-v3-settings').addEventListener('click', () => { v3Modal.hidden = true; });
    v3Modal.addEventListener('click', (event) => {
      if (event.target === v3Modal) v3Modal.hidden = true;
    });
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !v3Modal.hidden) v3Modal.hidden = true;
    });

    // 曲线图 vs 对比明细表 vs 离线页置换六算法实验 标签页切换
    const tabCharts = mustEl('tab-v3-charts');
    const tabTable = mustEl('tab-v3-table');
    const tabReplacement = mustEl('tab-v3-replacement');
    const paneCharts = mustEl('v3-pane-charts');
    const paneTable = mustEl('v3-pane-table');
    const paneReplacement = mustEl('v3-pane-replacement');
    const activateSubtab = (which: 'charts' | 'table' | 'replacement'): void => {
      tabCharts.classList.toggle('active', which === 'charts');
      tabTable.classList.toggle('active', which === 'table');
      tabReplacement.classList.toggle('active', which === 'replacement');
      paneCharts.hidden = which !== 'charts';
      paneTable.hidden = which !== 'table';
      paneReplacement.hidden = which !== 'replacement';
    };
    tabCharts.addEventListener('click', () => {
      activateSubtab('charts');
      for (const inst of this.charts) inst.resize();
      this.drawCharts();
    });
    tabTable.addEventListener('click', () => {
      activateSubtab('table');
    });
    tabReplacement.addEventListener('click', () => {
      activateSubtab('replacement');
    });

    // 离线页置换实验控件绑定：预设切换、运行按钮、切换轨迹算法
    const prPreset = mustEl<HTMLSelectElement>('pr-preset-select');
    prPreset.addEventListener('change', () => {
      const opt = prPreset.selectedOptions[0];
      if (!opt) return;
      mustEl<HTMLInputElement>('pr-seq-input').value = opt.value;
      const framesAttr = opt.dataset.frames;
      if (framesAttr) mustEl<HTMLInputElement>('pr-frames-input').value = framesAttr;
      this.runPageReplacementLab();
    });
    mustEl<HTMLButtonElement>('btn-pr-run').addEventListener('click', () => {
      this.runPageReplacementLab();
    });
    mustEl<HTMLSelectElement>('pr-trace-policy').addEventListener('change', () => {
      this.renderPageReplacementTrace();
    });
  }

  // 同步运行按钮文案（运行中 / 暂停中 / 已到终点可重新运行）、active 高亮类与 data-running 属性
  private updateRunButton(): void {
    const btn = mustEl<HTMLButtonElement>('btn-v3-run');
    setText(btn, this.v3Running ? '⏸ 暂停对比' : (this.leftKernel.tick >= this.durationTicks ? '↻ 重新运行对比' : '▶ 运行对比'));
    btn.classList.toggle('active', this.v3Running);
    btn.dataset.running = this.v3Running ? 'true' : 'false';
  }

  // 重新加载左右对比：读取并收敛工具栏参数，构建唯一 ScenarioPlan 供左右两个内核共享，清空历史并回到 t=0
  reloadCompare(initial = false): void {
    // 策略下拉框为空时回退默认 G1_FF / G4_OURS；场景编号不在合法集合内时回退 S2
    const leftPolicy = mustEl<HTMLSelectElement>('view3-left-policy').value || 'G1_FF';
    const rightPolicy = mustEl<HTMLSelectElement>('view3-right-policy').value || 'G4_OURS';
    const sidRaw = mustEl<HTMLSelectElement>('view3-scenario').value as ScenarioId;
    const scenarioId: ScenarioId = SCENARIO_IDS.includes(sidRaw) ? sidRaw : 'S2';
    // 解析种子为非负整数：非法输入（NaN 或负数）回退默认 42，并把校验后的值回写到种子输入框
    const seedVal = Number.parseInt(mustEl<HTMLInputElement>('view3-seed').value, 10);
    const seed = Number.isFinite(seedVal) && seedVal >= 0 ? seedVal : 42;
    mustEl<HTMLInputElement>('view3-seed').value = String(seed);
    mustEl<HTMLSelectElement>('view3-scenario').value = scenarioId;
    // 把校验后的场景与种子保存到实例字段，后续导出 CSV 配置摘要与文件名时直接使用
    this.scenarioId = scenarioId;
    this.seed = seed;
    setText(mustEl('v3-cfg-summary'), `${leftPolicy} vs ${rightPolicy} · ${scenarioId} · seed=${seed}`);

    // 固定 8 核、RR 调度、开启后台守护，保证左右唯一变量是策略组；对比总时长取自该场景的 ScenarioPlan
    const cpuCount = 8;
    const plan = buildScenarioPlan(scenarioId, seed);
    this.durationTicks = plan.durationTicks || DURATION_TICKS;
    // 左右两个 Kernel 实例仅在 policyGroup 上不同，种子、核数、调度器与后台守护开关完全一致
    this.leftKernel = new Kernel({
      rootSeed: seed,
      cpuCount,
      schedulerAlgorithm: 'RR',
      policyGroup: leftPolicy,
      backgroundDaemons: true,
    });
    this.rightKernel = new Kernel({
      rootSeed: seed,
      cpuCount,
      schedulerAlgorithm: 'RR',
      policyGroup: rightPolicy,
      backgroundDaemons: true,
    });
    // 将同一份 ScenarioPlan 外部到达计划分别装载进左右内核，严格保证两边接收的负载输入一致
    this.leftKernel.loadScenarioPlan(plan);
    this.rightKernel.loadScenarioPlan(plan);

    // 复位运行标志、步进欠账与历史样本数组，立即记录 t=0 初始样本并重建图例、刷新全部面板
    this.v3Running = true;
    this.tickDebt = 0;
    this.samples = [];
    this.lastSampleTick = 0;
    this.recordSample(true);
    this.chartsNeedFullReset = true; // 换场景/换策略复位时恢复全部曲线默认显示
    this.updateRunButton();
    this.buildChartLegends();
    this.refreshAllPanels(true);
    void initial;
  }

  // 左右双内核同步步进 n tick（取非负整数），步进后严格校验两边 tick 相等，失同步立即抛错暴露问题
  private stepBoth(n: number, forceSample = false): void {
    const safeN = Math.max(0, Math.floor(n));
    // 仅在步数大于 0 时才分别调用左右内核的 step，保证两边每次推进的整数 tick 数完全相同
    if (safeN > 0) {
      this.leftKernel.step(safeN);
      this.rightKernel.step(safeN);
    }
    // 同步性硬校验：一旦出现左右 tick 不一致立即抛出异常，防止后续曲线与表格误读
    if (this.leftKernel.tick !== this.rightKernel.tick) {
      throw new Error(`双实例 tick 失同步：left=${this.leftKernel.tick}, right=${this.rightKernel.tick}`);
    }
    // 步进结束后按采样间隔规则（或强制标志）记录一个时间序列采样点
    this.recordSample(forceSample);
  }

  // 记录一条时间序列采样：非强制模式距上次采样不足 SAMPLE_STEP(25) tick 时跳过；严格从 MetricsSnapshot 读取指标不直触 memory 内部对象
  private recordSample(force: boolean): void {
    const tick = this.leftKernel.tick;
    if (!force && tick - this.lastSampleTick < SAMPLE_STEP) return;
    const lm = this.leftKernel.getMetricsSnapshot();
    const rm = this.rightKernel.getMetricsSnapshot();
    // 把当前 tick 与左右两侧的 FreePool、半满率、准入率、OOM、完成批次、Slab 归还打包压入样本数组
    this.samples.push({
      tick,
      leftFree: lm.freePoolFrames,
      rightFree: rm.freePoolFrames,
      leftRetained: lm.retainedPagePermille,
      rightRetained: rm.retainedPagePermille,
      leftAdmission: lm.admissionRatePermille,
      rightAdmission: rm.admissionRatePermille,
      leftOom: lm.oomRejectCount,
      rightOom: rm.oomRejectCount,
      leftCompleted: lm.completedTaskCount,
      rightCompleted: rm.completedTaskCount,
      leftSlab: lm.slabPagesRecycled,
      rightSlab: rm.slabPagesRecycled,
    });
    this.lastSampleTick = tick;
    // 样本总数超过 MAX_SAMPLES(1000) 时从头部剔除最旧样本，限制长时间运行的内存占用
    if (this.samples.length > MAX_SAMPLES) {
      this.samples.splice(0, this.samples.length - MAX_SAMPLES);
    }
  }

  // 重建图表下方的“实时数值读数条”（纯文字读数，不做成线条图例以免与 ECharts 可点击图例混淆）与对比表左右表头
  private buildChartLegends(): void {
    this.legendNodes.clear();
    const lp = getPolicyPreset(this.leftKernel.getConfig().policyGroup);
    const rp = getPolicyPreset(this.rightKernel.getConfig().policyGroup);
    const leftName = `左 ${lp.groupId}`;
    const rightName = `右 ${rp.groupId}`;

    // 在指定读数容器追加一个“同色小圆点 + 数值文本”结构并缓存数值节点，颜色与 ECharts 曲线一一对应
    const addItem = (hostId: string, key: string, color: string, base: string): void => {
      const host = mustEl(hostId);
      const chip = el('span', 'legend-chip');
      const dot = el('span', '', '● ');
      dot.style.color = color;
      const value = el('span', '', base);
      chip.append(dot, value);
      host.appendChild(chip);
      this.legendNodes.set(key, { value, base });
    };

    for (const id of ['v3-legend-1', 'v3-legend-2', 'v3-legend-3', 'v3-legend-4']) {
      const host = mustEl(id);
      host.replaceChildren();
      host.appendChild(el('span', 'muted', '当前值读数：'));
    }
    // 各图读数颜色与对应 ECharts 序列颜色严格一致（同图内各不相同）
    addItem('v3-legend-1', 'c1-l', CHART_COLORS.orange, `${leftName} FreePool`);
    addItem('v3-legend-1', 'c1-r', CHART_COLORS.blue, `${rightName} FreePool`);

    addItem('v3-legend-2', 'c2-la', CHART_COLORS.orange, `${leftName} 准入`);
    addItem('v3-legend-2', 'c2-ra', CHART_COLORS.blue, `${rightName} 准入`);
    addItem('v3-legend-2', 'c2-lr', CHART_COLORS.purple, '左半满');
    addItem('v3-legend-2', 'c2-rr', CHART_COLORS.green, '右半满');

    addItem('v3-legend-3', 'c3-lo', CHART_COLORS.orange, `${leftName} OOM`);
    addItem('v3-legend-3', 'c3-ro', CHART_COLORS.blue, `${rightName} OOM`);
    addItem('v3-legend-3', 'c3-lc', CHART_COLORS.purple, '左完成批次');
    addItem('v3-legend-3', 'c3-rc', CHART_COLORS.green, '右完成批次');

    addItem('v3-legend-4', 'c4-l', CHART_COLORS.orange, `${leftName} Slab 归还`);
    addItem('v3-legend-4', 'c4-r', CHART_COLORS.blue, `${rightName} Slab 归还`);

    // 同步刷新对比表表头文本为“左侧/右侧 + 策略短标签 + 策略组编号”
    const leftPreset = getPolicyPreset(this.leftKernel.getConfig().policyGroup);
    const rightPreset = getPolicyPreset(this.rightKernel.getConfig().policyGroup);
    setText(mustEl('v3-th-left'), `左侧 ${leftPreset.shortLabel} (${leftPreset.groupId})`);
    setText(mustEl('v3-th-right'), `右侧 ${rightPreset.shortLabel} (${rightPreset.groupId})`);
  }

  // 刷新四张图图例条目末尾的实时数值（统一经由公开指标快照读取，避免绕过门面直触 memory）
  private refreshLegendsCurrentValues(): void {
    const mL = this.leftKernel.getMetricsSnapshot();
    const mR = this.rightKernel.getMetricsSnapshot();
    const fL = mL.freePoolFrames;
    const fR = mR.freePoolFrames;
    // 内部小工具：按图例 key 找到缓存节点，把 base 前缀与新后缀拼在一起写入文本
    const setL = (key: string, suffix: string): void => {
      const item = this.legendNodes.get(key);
      if (item) setText(item.value, `${item.base}: ${suffix}`);
    };
    // 依次刷新 12 个图例项的实时数值后缀：图 1 FreePool、图 2 准入/半满百分比、图 3 OOM/完成数、图 4 Slab 归还
    setL('c1-l', `${fL} 片`);
    setL('c1-r', `${fR} 片`);
    setL('c2-la', `${(mL.admissionRatePermille / 10).toFixed(1)}%`);
    setL('c2-ra', `${(mR.admissionRatePermille / 10).toFixed(1)}%`);
    setL('c2-lr', `${(mL.retainedPagePermille / 10).toFixed(1)}%`);
    setL('c2-rr', `${(mR.retainedPagePermille / 10).toFixed(1)}%`);
    setL('c3-lo', `${mL.oomRejectCount}`);
    setL('c3-ro', `${mR.oomRejectCount}`);
    setL('c3-lc', `${mL.completedTaskCount}`);
    setL('c3-rc', `${mR.completedTaskCount}`);
    setL('c4-l', `${mL.slabPagesRecycled}`);
    setL('c4-r', `${mR.slabPagesRecycled}`);
  }

  // 刷新左右小矩阵卡片信息、两张物理页小矩阵、进度条提示、对比表与图例数值，可选一并重绘四张曲线图
  private refreshAllPanels(drawChartsToo: boolean): void {
    // 读取左右内核完整快照与对应策略预设对象，并取内存快照中的 FreePool 剩余片数用于副文本显示
    const leftSnap = this.leftKernel.snapshot();
    const rightSnap = this.rightKernel.snapshot();
    const lp = getPolicyPreset(leftSnap.config.policyGroup);
    const rp = getPolicyPreset(rightSnap.config.policyGroup);
    const freeL = leftSnap.memory.freePoolFrames;
    const freeR = rightSnap.memory.freePoolFrames;
    const privFreeL = leftSnap.zoneSummaries.reduce((acc, z) => acc + (z.privateFreeCount ?? 0), 0);
    const privFreeR = rightSnap.zoneSummaries.reduce((acc, z) => acc + (z.privateFreeCount ?? 0), 0);

    // 更新左右卡片主标题与副文本：G3 固定配额模式补充各区私有空闲总片数，避免误把 FreePool=0 读作全程耗尽
    setText(mustEl('v3-left-title'), `左侧：${lp.shortLabel} · ${lp.label}`);
    setText(mustEl('v3-right-title'), `右侧：${rp.shortLabel} · ${rp.label}`);
    setText(
      mustEl('v3-left-sub'),
      leftSnap.memory.layoutMode === 'G3_QUOTA'
        ? `策略组 ${leftSnap.config.policyGroup} · 模式 ${leftSnap.memory.layoutMode}\ntick = ${leftSnap.tick} · 各区私有空闲合计 = ${privFreeL} 片（公共池 FreePool=0 属配额模式预期）`
        : `策略组 ${leftSnap.config.policyGroup} · 模式 ${leftSnap.memory.layoutMode}\ntick = ${leftSnap.tick} · FreePool = ${freeL} / ${leftSnap.memory.zoneIndex.length} 片 · 占用 = ${leftSnap.memory.zoneIndex.length - freeL} 片`,
    );
    mustEl('v3-left-sub').style.whiteSpace = 'pre-line';
    setText(
      mustEl('v3-right-sub'),
      rightSnap.memory.layoutMode === 'G3_QUOTA'
        ? `策略组 ${rightSnap.config.policyGroup} · 模式 ${rightSnap.memory.layoutMode}\ntick = ${rightSnap.tick} · 各区私有空闲合计 = ${privFreeR} 片（公共池 FreePool=0 属配额模式预期）`
        : `策略组 ${rightSnap.config.policyGroup} · 模式 ${rightSnap.memory.layoutMode}\ntick = ${rightSnap.tick} · FreePool = ${freeR} / ${rightSnap.memory.zoneIndex.length} 片 · 占用 = ${rightSnap.memory.zoneIndex.length - freeR} 片`,
    );
    mustEl('v3-right-sub').style.whiteSpace = 'pre-line';
    // 把当前左右策略组编号写到卡片 dataset 中，方便自动化测试确认两侧加载的策略无误
    mustEl('v3-left-card').dataset.policy = leftSnap.config.policyGroup;
    mustEl('v3-right-card').dataset.policy = rightSnap.config.policyGroup;

    // 固定 scale=1、pan=0、ts=0 绘制左右两张小矩阵：关闭缩放平移与动效偏移，保证两边视图严格同尺度对比
    drawMatrix(mustEl<HTMLCanvasElement>('v3-left-matrix'), {
      snap: leftSnap.memory,
      zones: leftSnap.zoneConfigs,
      totalFrames: leftSnap.memory.zoneIndex.length,
      scale: 1,
      panX: 0,
      panY: 0,
      ts: 0,
      showFlags: true,
    });
    drawMatrix(mustEl<HTMLCanvasElement>('v3-right-matrix'), {
      snap: rightSnap.memory,
      zones: rightSnap.zoneConfigs,
      totalFrames: rightSnap.memory.zoneIndex.length,
      scale: 1,
      panX: 0,
      panY: 0,
      ts: 0,
      showFlags: true,
    });

    // 更新 tick 数字、进度组件的悬浮提示 title 以及 dataset.tick / dataset.synced 同步状态标记
    setText(mustEl('v3-tick'), String(this.leftKernel.tick));
    const progressText = this.leftKernel.tick >= this.durationTicks && !this.v3Running
      ? `tick ${this.leftKernel.tick} / ${this.durationTicks}（已到达目标时长，自动暂停；可单步或点重新运行）`
      : `tick ${this.leftKernel.tick} / ${this.durationTicks} · 左右同步=${this.leftKernel.tick === this.rightKernel.tick ? '是' : '否'}`;
    mustEl('v3-progress').title = progressText;
    mustEl('v3-progress').dataset.tick = String(this.leftKernel.tick);
    mustEl('v3-progress').dataset.synced = this.leftKernel.tick === this.rightKernel.tick ? 'true' : 'false';

    // 刷新对比表数值与图例当前值；仅在显式要求 drawChartsToo 时重绘四张曲线图以节省绘制开销
    this.updateTableCells();
    this.refreshLegendsCurrentValues();
    if (drawChartsToo) this.drawCharts();
  }

  // 刷新对比表所有单元格：对 G3 固定配额模式的公共池耗尽列做明确消歧提示，同时保持 raw 数值写入 dataset
  private updateTableCells(): void {
    const mL = this.leftKernel.getMetricsSnapshot();
    const mR = this.rightKernel.getMetricsSnapshot();
    const fL = mL.freePoolFrames;
    const fR = mR.freePoolFrames;
    const leftIsG3 = getPolicyPreset(this.leftKernel.getConfig().policyGroup).poolMode === 'G3_QUOTA';
    const rightIsG3 = getPolicyPreset(this.rightKernel.getConfig().policyGroup).poolMode === 'G3_QUOTA';
    for (const def of METRIC_ROWS) {
      const nodes = this.tableRowNodes.get(def.key);
      if (!nodes) continue;
      // 调用该指标定义的取值函数分别得到左右原始数值，并计算右减左的差值 d
      const lv = def.value(mL, fL);
      const rv = def.value(mR, fR);
      const d = rv - lv;
      if (def.key === 'poolEmptyTimePermille' && (leftIsG3 || rightIsG3)) {
        setText(nodes.left, leftIsG3 ? '—（G3 无私有公共池）' : def.format(lv));
        setText(nodes.right, rightIsG3 ? '—（G3 无私有公共池）' : def.format(rv));
        setText(nodes.diff, '—');
        setText(nodes.rel, '—');
      } else {
        setText(nodes.left, leftIsG3 && def.key === 'freePoolFrames' ? `${def.format(lv)}（空闲在各区私有池）` : def.format(lv));
        setText(nodes.right, rightIsG3 && def.key === 'freePoolFrames' ? `${def.format(rv)}（空闲在各区私有池）` : def.format(rv));
        // 差值列优先使用该指标自定义的 formatDiff（如千分比转百分点），未定义时退回带符号整数格式
        setText(nodes.diff, def.formatDiff ? def.formatDiff(d) : signedInt(d));
        // 相对变化以左值为基准取绝对值分母；正变化带 + 号并保留 1 位小数，随后把左右原始数值写入行 dataset
        const rel = lv === 0 ? null : (d / Math.abs(lv)) * 100;
        setText(nodes.rel, rel === null ? '—' : `${rel > 0 ? '+' : ''}${rel.toFixed(1)}%`);
      }
      const row = mustEl(`v3-row-${def.key}`);
      row.dataset.leftRaw = String(lv);
      row.dataset.rightRaw = String(rv);
    }
  }

  // 惰性初始化四个 ECharts 实例并用 requestAnimationFrame 包裹 resize，彻底消掉 ResizeObserver 环回控制台报错
  private ensureECharts(): void {
    if (this.charts.length === 4) return;
    for (let i = 1; i <= 4; i += 1) {
      this.charts.push(echarts.init(mustEl(`v3-chart-${i}`), undefined, { renderer: 'canvas' }));
    }
    if (typeof ResizeObserver !== 'undefined' && !this.chartsResizeObserver) {
      this.chartsResizeObserver = new ResizeObserver(() => {
        window.cancelAnimationFrame(this.resizeRafId);
        this.resizeRafId = window.requestAnimationFrame(() => {
          for (const inst of this.charts) {
            const dom = inst.getDom();
            if (dom.clientWidth > 0 && dom.clientHeight > 0) inst.resize();
          }
        });
      });
      for (const inst of this.charts) this.chartsResizeObserver.observe(inst.getDom());
    }
  }

  // 运行纯离线经典页置换六算法对比实验并渲染摘要对比表及逐步轨迹
  private runPageReplacementLab(): void {
    const rawSeq = mustEl<HTMLInputElement>('pr-seq-input').value;
    const tokens = rawSeq.split(/[\s,，;；]+/).map((s) => s.trim()).filter((s) => s.length > 0);
    const refs: number[] = [];
    for (const tok of tokens) {
      const n = Number(tok);
      if (!Number.isSafeInteger(n) || n < 0) {
        showGlobalToast(`页号序列包含非法项 "${tok}"，请输入非负整数并用逗号或空格分隔`, 'warning');
        return;
      }
      refs.push(n);
    }
    const rawFrames = Number.parseInt(mustEl<HTMLInputElement>('pr-frames-input').value, 10);
    const frameCount = Number.isInteger(rawFrames) && rawFrames >= 1 ? Math.min(16, rawFrames) : 3;
    mustEl<HTMLInputElement>('pr-frames-input').value = String(frameCount);

    const results = PAGE_REPLACEMENT_POLICIES.map((pol) => simulatePageReplacement(refs, frameCount, pol));
    this.lastPrResults = results;
    setText(mustEl('pr-summary-meta'), `引用长度 ${refs.length} · 物理框数 ${frameCount}`);

    const tbody = mustEl('pr-summary-body');
    tbody.replaceChildren();
    const minFaults = results.reduce((acc, r) => Math.min(acc, r.faults), Number.POSITIVE_INFINITY);
    const selectedTracePolicy = mustEl<HTMLSelectElement>('pr-trace-policy').value as PageReplacementPolicy;

    for (const res of results) {
      const tr = el('tr');
      if (res.policy === selectedTracePolicy) tr.classList.add('row-current');
      tr.style.cursor = 'pointer';
      tr.title = '点击查看该算法的逐步装入与淘汰轨迹';
      tr.addEventListener('click', () => {
        mustEl<HTMLSelectElement>('pr-trace-policy').value = res.policy;
        this.renderPageReplacementTrace();
        for (const row of Array.from(tbody.children)) {
          row.classList.toggle('row-current', row === tr);
        }
      });

      const isOpt = isOfflinePageReplacementPolicy(res.policy);
      const hitRatePermille = res.references === 0 ? 0 : 1000 - res.faultRatePermille;
      const algoTd = el('td', 'mono', res.policy);
      const attrTd = el('td');
      attrTd.appendChild(el('span', isOpt ? 'tag-badge' : 'model-badge', isOpt ? '离线理论参考' : '在线算法'));
      const hitsTd = el('td', 'mono', String(res.hits));
      const faultsTd = el('td', 'mono', `${res.faults}${res.faults === minFaults && res.references > 0 ? ' ★' : ''}`);
      const evictsTd = el('td', 'mono', String(res.evictions));
      const faultRateTd = el('td', 'mono', `${(res.faultRatePermille / 10).toFixed(1)}%`);
      const hitRateTd = el('td', 'mono', `${(hitRatePermille / 10).toFixed(1)}%`);
      tr.append(algoTd, attrTd, hitsTd, faultsTd, evictsTd, faultRateTd, hitRateTd);
      tbody.appendChild(tr);
    }
    this.renderPageReplacementTrace();
  }

  // 根据所选算法渲染逐步装入与淘汰轨迹明细
  private renderPageReplacementTrace(): void {
    const policy = mustEl<HTMLSelectElement>('pr-trace-policy').value as PageReplacementPolicy;
    const found = this.lastPrResults.find((r) => r.policy === policy) ?? this.lastPrResults[0];
    const tbody = mustEl('pr-trace-body');
    tbody.replaceChildren();
    if (!found) {
      setText(mustEl('pr-trace-title'), '逐步装入与淘汰轨迹');
      return;
    }
    const isOpt = isOfflinePageReplacementPolicy(found.policy);
    setText(
      mustEl('pr-trace-title'),
      `${found.policy}${isOpt ? '（离线理论参考）' : ''} 逐步轨迹 · 命中 ${found.hits} / 缺页 ${found.faults}`,
    );
    for (const step of found.trace) {
      const tr = el('tr');
      tr.appendChild(el('td', 'mono', String(step.index)));
      tr.appendChild(el('td', 'mono', String(step.page)));
      const resTd = el('td');
      resTd.appendChild(el('span', `state-pill ${step.hit ? 'state-RUNNING' : 'state-NEW'}`, step.hit ? '命中' : '缺页'));
      tr.appendChild(resTd);
      tr.appendChild(el('td', 'mono', step.victim === null ? '—' : `淘汰 ${step.victim}`));
      tr.appendChild(el('td', 'mono', `[${step.frames.join(', ')}]`));
      tbody.appendChild(tr);
    }
  }

  // 构建单张 ECharts 折线图配置：原生 legend 支持点击显隐线条，动画关闭保证实时刷新平稳，序列颜色严格唯一
  private buildEChartOption(
    s: readonly CompareSample[],
    xMax: number,
    specs: ReadonlyArray<{ name: string; color: string; rightAxis?: boolean; dashed?: boolean; pick: (p: CompareSample) => number }>,
    opt: { leftMin?: number; leftMax?: number; rightMin?: number; rightMax?: number; fmt: (v: number) => string },
  ): EChartsCoreOption {
    const colors = specs.map((sp) => sp.color);
    // 硬校验：同一图内不得出现两个相同颜色的序列（小写归一后比较十六进制色值）
    if (new Set(colors.map((c) => c.toLowerCase())).size !== colors.length) {
      throw new Error(`同一图表内曲线颜色重复：${colors.join(',')}`);
    }
    const hasRight = specs.some((sp) => sp.rightAxis);

    const leftAxis: Record<string, unknown> = {
      type: 'value',
      min: opt.leftMin ?? 0,
      axisLabel: { color: '#475569', fontSize: 10 },
      axisLine: { show: true, lineStyle: { color: '#94A3B8' } },
      splitLine: { lineStyle: { color: '#E2E8F0' } },
    };
    if (opt.leftMax !== undefined) leftAxis.max = opt.leftMax;
    const yAxis: Array<Record<string, unknown>> = [leftAxis];
    if (hasRight) {
      const rightAxis: Record<string, unknown> = {
        type: 'value',
        position: 'right',
        min: opt.rightMin ?? 0,
        axisLabel: { color: '#475569', fontSize: 10 },
        axisLine: { show: true, lineStyle: { color: '#94A3B8' } },
        splitLine: { show: false },
      };
      if (opt.rightMax !== undefined) rightAxis.max = opt.rightMax;
      yAxis.push(rightAxis);
    }

    return {
      backgroundColor: '#FFFFFF',
      animation: false,
      color: colors,
      legend: {
        type: 'scroll',
        selectedMode: true, // 开启点击图例切换显示/隐藏对应曲线
        top: 2,
        left: 10,
        right: 10,
        itemWidth: 20,
        itemHeight: 10,
        itemGap: 14,
        inactiveColor: '#94A3B8',
        textStyle: { color: '#0F172A', fontSize: 11 },
        pageIconColor: CHART_COLORS.blue,
        pageIconInactiveColor: '#CBD5E1',
        pageTextStyle: { color: '#475569' },
      },
      tooltip: {
        trigger: 'axis',
        backgroundColor: 'rgba(255,255,255,0.97)',
        borderColor: '#CBD5E1',
        textStyle: { color: '#0F172A', fontSize: 11 },
        axisPointer: { type: 'line', lineStyle: { color: '#94A3B8' } },
        valueFormatter: (v: unknown) => opt.fmt(Number(v)),
      },
      grid: { left: 52, right: hasRight ? 58 : 22, top: 38, bottom: 26 },
      xAxis: {
        type: 'value',
        min: 0,
        max: xMax,
        axisLabel: { color: '#475569', fontSize: 10 },
        axisLine: { lineStyle: { color: '#94A3B8' } },
        splitLine: { show: false },
      },
      yAxis: yAxis as EChartsCoreOption['yAxis'],
      series: specs.map((sp) => ({
        name: sp.name,
        type: 'line' as const,
        yAxisIndex: sp.rightAxis ? 1 : 0,
        showSymbol: false,
        symbolSize: 4,
        smooth: false,
        lineStyle: { width: 2, color: sp.color, type: sp.dashed ? ('dashed' as const) : ('solid' as const) },
        itemStyle: { color: sp.color },
        emphasis: { focus: 'none' as const, lineStyle: { width: 3 } },
        data: s.map((p) => [p.tick, sp.pick(p)]),
      })),
    };
  }

  // 用 ECharts 绘制四张时间序列曲线图；平时 merge 更新以保留用户点击图例设置的显隐状态，reload 时 notMerge 全量重置
  private drawCharts(): void {
    this.ensureECharts();
    const s = this.samples;
    const tick = this.leftKernel.tick;
    const xMax = Math.max(this.durationTicks, tick, s.at(-1)?.tick ?? 0);
    const totalFrames = this.leftKernel.getConfig().totalFrames;
    const intFmt = (v: number): string => String(Math.round(v));

    // 图 1：左橙右蓝两种颜色（FreePool 水位）
    const opt1 = this.buildEChartOption(
      s,
      xMax,
      [
        { name: '左 FreePool', color: CHART_COLORS.orange, pick: (p) => p.leftFree },
        { name: '右 FreePool', color: CHART_COLORS.blue, pick: (p) => p.rightFree },
      ],
      { leftMin: 0, leftMax: totalFrames, fmt: intFmt },
    );

    // 图 2：准入与半满共 4 条线，颜色依次橙、蓝、紫、绿，同图严格四色互不相同（实线准入 / 虚线半满）
    const opt2 = this.buildEChartOption(
      s,
      xMax,
      [
        { name: '左准入率', color: CHART_COLORS.orange, pick: (p) => p.leftAdmission / 10 },
        { name: '右准入率', color: CHART_COLORS.blue, pick: (p) => p.rightAdmission / 10 },
        { name: '左半满率', color: CHART_COLORS.purple, dashed: true, pick: (p) => p.leftRetained / 10 },
        { name: '右半满率', color: CHART_COLORS.green, dashed: true, pick: (p) => p.rightRetained / 10 },
      ],
      { leftMin: 0, leftMax: 100, fmt: (v) => `${v.toFixed(1)}%` },
    );

    // 图 3：双纵轴共 4 条线，颜色依次橙、蓝、紫、绿，同图严格四色互不相同（左轴 OOM / 右轴完成批次）
    const opt3 = this.buildEChartOption(
      s,
      xMax,
      [
        { name: '左 OOM', color: CHART_COLORS.orange, pick: (p) => p.leftOom },
        { name: '右 OOM', color: CHART_COLORS.blue, pick: (p) => p.rightOom },
        { name: '左完成批次', color: CHART_COLORS.purple, rightAxis: true, pick: (p) => p.leftCompleted },
        { name: '右完成批次', color: CHART_COLORS.green, rightAxis: true, pick: (p) => p.rightCompleted },
      ],
      { leftMin: 0, rightMin: 0, fmt: intFmt },
    );

    // 图 4：左橙右蓝两种颜色（Slab 整片归还次数）
    const opt4 = this.buildEChartOption(
      s,
      xMax,
      [
        { name: '左 Slab 归还', color: CHART_COLORS.orange, pick: (p) => p.leftSlab },
        { name: '右 Slab 归还', color: CHART_COLORS.blue, pick: (p) => p.rightSlab },
      ],
      { leftMin: 0, fmt: intFmt },
    );

    const options = [opt1, opt2, opt3, opt4];
    for (let i = 0; i < this.charts.length; i += 1) {
      const inst = this.charts[i]!;
      if (this.chartsNeedFullReset) inst.setOption(options[i]!, true);
      else inst.setOption(options[i]!, { lazyUpdate: true });
    }
    this.chartsNeedFullReset = false;
  }

  // 构建导出 CSV 的客观指标摘要数据行：严格从 MetricsSnapshot 取数，并对 G3 公共池空耗占比做口径标注
  private buildSummaryCsvRows(): Array<Array<string | number>> {
    const mL = this.leftKernel.getMetricsSnapshot();
    const mR = this.rightKernel.getMetricsSnapshot();
    const fL = mL.freePoolFrames;
    const fR = mR.freePoolFrames;
    const leftIsG3 = getPolicyPreset(this.leftKernel.getConfig().policyGroup).poolMode === 'G3_QUOTA';
    const rightIsG3 = getPolicyPreset(this.rightKernel.getConfig().policyGroup).poolMode === 'G3_QUOTA';
    const rows: Array<Array<string | number>> = [];
    for (const def of METRIC_ROWS) {
      const lv = def.value(mL, fL);
      const rv = def.value(mR, fR);
      if (def.key === 'poolEmptyTimePermille' && (leftIsG3 || rightIsG3)) {
        rows.push([def.label, leftIsG3 ? '—（G3 无私有公共池）' : lv, rightIsG3 ? '—（G3 无私有公共池）' : rv, '—', '—']);
        continue;
      }
      // 相对变化以左值绝对值为分母计算百分比并保留两位小数，左值为 0 时用破折号表示不可比
      const rel = lv === 0 ? '—' : `${(((rv - lv) / Math.abs(lv)) * 100).toFixed(2)}%`;
      rows.push([def.label, lv, rv, rv - lv, rel]);
    }
    return rows;
  }

  // 导出实验 CSV：包含配置摘要区、全部指标当前汇总表与全部历史时间序列，开头加 UTF-8 BOM 防止表格软件乱码
  async exportCompareCsv(): Promise<SaveOutcome> {
    const lc = this.leftKernel.getConfig();
    const rc = this.rightKernel.getConfig();
    const tick = this.leftKernel.tick;
    // 第一段为实验配置摘要行：场景、种子、tick、时长、左右策略组、核数与调度算法、K 配置与同步一致性结论
    const rows: Array<Array<string | number>> = [
      ['SimOS 同负载双实例对比实验导出', ''],
      ['场景 scenarioId', this.scenarioId],
      ['种子 seed', this.seed],
      ['当前 tick', tick],
      ['durationTicks', this.durationTicks],
      ['左策略组', lc.policyGroup],
      ['右策略组', rc.policyGroup],
      ['左 CPU 核数 / 调度', `${lc.cpuCount} / ${lc.schedulerAlgorithm}`],
      ['右 CPU 核数 / 调度', `${rc.cpuCount} / ${rc.schedulerAlgorithm}`],
      ['左 K 配置', lc.kConfig],
      ['右 K 配置', rc.kConfig],
      ['左右 tick 严格一致', this.leftKernel.tick === this.rightKernel.tick ? '是' : '否'],
      [],
      // 第二段为客观指标当前值汇总表头（后接 buildSummaryCsvRows 的 12 行数据）
      ['客观指标摘要', `左侧 ${lc.policyGroup}`, `右侧 ${rc.policyGroup}`, '差值（右-左，原始单位）', '相对变化 %'],
      ...this.buildSummaryCsvRows(),
      [],
      // 第三段为历史采样时间序列标题说明行与 13 列字段表头（1 列 tick + 左右各 6 项指标）
      ['历史采样时间序列（每 25 tick 采样，原始单位：帧片 / 千分比 ‰ / 次数）'],
      [
        'tick',
        'left_free_pool_frames', 'right_free_pool_frames',
        'left_retained_permille', 'right_retained_permille',
        'left_admission_permille', 'right_admission_permille',
        'left_oom_reject_count', 'right_oom_reject_count',
        'left_completed_task_count', 'right_completed_task_count',
        'left_slab_pages_recycled', 'right_slab_pages_recycled',
      ],
    ];
    // 把全部历史时间序列采样点逐行追加到 CSV 数据区（原始帧片 / 千分比 / 次数单位）
    for (const p of this.samples) {
      rows.push([
        p.tick, p.leftFree, p.rightFree, p.leftRetained, p.rightRetained,
        p.leftAdmission, p.rightAdmission, p.leftOom, p.rightOom,
        p.leftCompleted, p.rightCompleted, p.leftSlab, p.rightSlab,
      ]);
    }
    // 拼接 UTF-8 BOM 与 CSV 文本，优先走 Electron 原生另存为对话框，非 Electron 环境自动退化为浏览器下载
    const content = '\uFEFF' + buildCsv(rows);
    // 默认文件名包含场景、种子与当前 tick，文件类型过滤器限定为 CSV 表格
    return saveTextContent({
      defaultName: `simos_compare_${this.scenarioId}_${this.seed}_${tick}.csv`,
      content,
      filters: [{ name: 'CSV 表格', extensions: ['csv'] }],
      filterName: 'CSV 表格',
      extensions: ['csv'],
    });
  }

  // 展示导出结果反馈：区分用户取消对话框与成功导出，同步更新导出状态栏文本并弹出对应类型 Toast
  private showExportFeedback(res: SaveOutcome): void {
    const msg = res.canceled
      ? '导出已取消（用户关闭原生另存为对话框）'
      : `已导出实验 CSV：${res.filePath ?? '浏览器下载已触发'}（UTF-8 BOM，共 ${this.samples.length} 个时间序列采样点）`;
    setText(mustEl('v3-export-status'), msg);
    showGlobalToast(msg, res.canceled ? 'warning' : 'success');
  }

  // 帧循环驱动：非激活视图直接跳过；运行时按 120 tick/s 折算步进欠账（单帧最多 60 tick），保证双实例同速推进
  renderFrame(_ts: number, deltaMs: number, active: boolean): void {
    if (!active) return;
    this.frameNo += 1;
    if (this.v3Running) {
      // 帧间隔限制在 0~100ms 防后台切回大步跳变，把毫秒折算为 120 tick/s 的欠账后取整步进
      this.tickDebt += (Math.min(100, Math.max(0, deltaMs)) * 120) / 1000;
      // 取欠账的整数部分作为本帧步数并夹取单帧上限 60，避免低帧率时单帧追赶过多 tick 造成卡顿
      let steps = Math.floor(this.tickDebt);
      if (steps > 60) steps = 60;
      if (steps >= 1) {
        // 扣除本次实际执行的整数步（Math.max 兜底确保欠账非负），小数余量累积到下一帧继续用
        this.tickDebt = Math.max(0, this.tickDebt - steps);
        this.stepBoth(steps, false);
      }
      // 到达目标时长终点：自动暂停、把按钮切为“重新运行对比”、强制补采终点样本并完整刷新一次画面后提前返回
      if (this.leftKernel.tick >= this.durationTicks) {
        this.v3Running = false;
        this.updateRunButton();
        this.recordSample(true);
        this.refreshAllPanels(true);
        this.lastChartTs = _ts;
        this.lastUiTs = _ts;
        return;
      }
    }
    // 运行中的分频节流：指标与小矩阵面板每 180ms 刷新一次（不重画曲线），曲线与图例每 110ms 刷新一次
    const ts = _ts;
    if (ts - this.lastUiTs >= 180) {
      this.lastUiTs = ts;
      this.refreshAllPanels(false);
    }
    if (ts - this.lastChartTs >= 110) {
      this.lastChartTs = ts;
      this.drawCharts();
      this.refreshLegendsCurrentValues();
    }
  }

  // 对外公开的 CSV 导出方法（供应用菜单或调试接口调用），复用导出逻辑并统一显示结果反馈
  exportCsvPublic(): Promise<SaveOutcome> {
    return this.exportCompareCsv().then((res) => {
      this.showExportFeedback(res);
      return res;
    });
  }

  // 返回左侧当前策略组的短标签（供外部调试或测试读取）
  getLeftPolicyLabel(): string {
    return getPolicyPreset(this.leftKernel.getConfig().policyGroup).shortLabel;
  }

  // 返回当前已记录的历史时间序列采样点数量
  getSampleCount(): number {
    return this.samples.length;
  }
}
