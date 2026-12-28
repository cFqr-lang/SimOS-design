import { computeSelfcheckLines } from '../../../01_组长_架构与内核/src/world/selfcheck';
import {
  mustEl, setText, setWidthPercent, showGlobalToast, showNativeDialog,
} from './native_api';
import type { SimosDebugApi } from './native_api';
import { WorkbenchView } from './view1';
import { LabView } from './view2';
import { CompareView } from './view3';
import './style.css';

// 应用外壳 HTML 模板：顶部品牌与三个视图标签页、平台标识与自检按钮、三个视图挂载容器，
// 以及全局共用的物理页片详情弹窗（内容由视图一填充）、一致性自检弹窗与全局 Toast 容器
// 模板内部为纯静态标签结构，不含任何动态脚本插值
const SHELL_HTML = `
  <div class="app-shell" id="simos-shell">
    <header class="app-topbar">
      <div class="brand-block">
        <span class="brand-title">SimOS 全形态操作系统仿真平台</span>
        <span class="brand-sub">v2.5.5 · 寿命感知内存管理 · KLT / ULT / LWP / Fiber</span>
      </div>
      <nav class="view-tabs" role="tablist" aria-label="三大仿真视图">
        <button id="tab-view1" data-testid="tab-view1" role="tab" aria-selected="true" aria-controls="view1-root" class="active">① 全景仿真工作台</button>
        <button id="tab-view2" data-testid="tab-view2" role="tab" aria-selected="false" aria-controls="view2-root">② 进程/线程形态与映射实验室</button>
        <button id="tab-view3" data-testid="tab-view3" role="tab" aria-selected="false" aria-controls="view3-root">③ 对比分析与实验数据视图</button>
      </nav>
      <div class="topbar-right">
        <span class="platform-pill" id="platform-info">SimOS Desktop</span>
        <button id="btn-selfcheck-top" type="button" title="与底部自检按钮完全相同的跨机一致性自检">🧪 一致性自检</button>
      </div>
    </header>
    <main class="view-host" id="view-host">
      <div id="view1-root" class="view-root" role="tabpanel" aria-labelledby="tab-view1" data-testid="view1-root"></div>
      <div id="view2-root" class="view-root" role="tabpanel" aria-labelledby="tab-view2" data-testid="view2-root" hidden></div>
      <div id="view3-root" class="view-root" role="tabpanel" aria-labelledby="tab-view3" data-testid="view3-root" hidden></div>
    </main>
  </div>

  <div id="page-modal" class="modal-backdrop" data-testid="page-modal" role="dialog" aria-modal="true" aria-labelledby="page-modal-title" hidden>
    <div class="modal-card">
      <div class="modal-header">
        <h3 id="page-modal-title">物理页片详情</h3>
        <button id="btn-close-page-modal" data-testid="btn-close-page-modal" class="modal-close" type="button" aria-label="关闭详情">×</button>
      </div>
      <div class="modal-body">
        <div class="detail-grid">
          <div class="detail-cell"><span>PFN 物理页片号</span><strong id="pd-pfn">—</strong></div>
          <div class="detail-cell"><span>所属寿命区 / 池模式</span><strong id="pd-zone">—</strong></div>
          <div class="detail-cell"><span>ownerPid / 属主含义</span><strong id="pd-owner">—</strong></div>
          <div class="detail-cell"><span>共享页标记 isSharedPage</span><strong id="pd-shared">—</strong></div>
          <div class="detail-cell"><span>slotSize 尺寸档</span><strong id="pd-slot">—</strong></div>
          <div class="detail-cell"><span>liveSlots / totalSlots</span><strong id="pd-live">—</strong></div>
          <div class="detail-cell"><span>pageLifeClass</span><strong id="pd-life">—</strong></div>
          <div class="detail-cell"><span>fillPermille 槽占用率</span><strong id="pd-fill">—</strong></div>
          <div class="detail-cell"><span>flagBits 位标志</span><strong id="pd-flags">—</strong></div>
          <div class="detail-cell"><span>clusterSiteId 聚簇站点</span><strong id="pd-cluster">—</strong></div>
          <div class="detail-cell"><span>覆盖块数量</span><strong id="pd-blocks-count">—</strong></div>
          <div class="detail-cell"><span>DMA 钉住计数</span><strong id="pd-pin">—</strong></div>
        </div>
        <div class="table-wrap" style="max-height:44vh">
          <table class="data-table" id="page-blocks-table">
            <thead>
              <tr>
                <th>blockId</th>
                <th>sizeBytes</th>
                <th>vaddr</th>
                <th>持有标签 handleHolders</th>
                <th>dmaPinCount</th>
                <th>allocSiteId</th>
              </tr>
            </thead>
            <tbody id="page-blocks-body"></tbody>
          </table>
        </div>
      </div>
    </div>
  </div>

  <div id="selfcheck-modal" class="modal-backdrop" data-testid="selfcheck-modal" role="dialog" aria-modal="true" aria-labelledby="selfcheck-title" hidden>
    <div class="modal-card selfcheck-card">
      <div class="modal-header">
        <h3 id="selfcheck-title">跨机一致性自检（固定种子 99 / 100 / 101）</h3>
        <button id="btn-close-selfcheck" data-testid="btn-close-selfcheck" class="modal-close" type="button" aria-label="关闭自检窗口">×</button>
      </div>
      <div class="modal-body">
        <div class="selfcheck-progress-wrap">
          <div class="bar-track"><div id="selfcheck-progress-bar" class="bar-fill fill-accent"></div></div>
          <div id="selfcheck-progress-text" class="muted">准备自检…</div>
        </div>
        <pre id="selfcheck-results" data-testid="selfcheck-results">尚未运行</pre>
        <p class="card-footnote" style="padding-left:0">
          直接调用 <span class="mono">world/selfcheck.ts</span> 的 <span class="mono">computeSelfcheckLines</span>（S1 · G4_OURS · K=3 · 8 核 · 每种子 10000 tick，每 200 tick 异步让出主线程）。结果与命令行自检脚本逐字一致；Electron 下同时弹出原生结果对话框。
        </p>
      </div>
    </div>
  </div>

  <div id="global-toast" class="global-toast" role="status" hidden></div>
`;

// 获取 Vite 页面入口的 #app 挂载根节点；若入口 HTML 缺失该节点则立即抛错终止启动
const rootElement = document.querySelector<HTMLDivElement>('#app');
if (!rootElement) throw new Error('找不到 #app 根节点');
// 一次性注入外壳结构，为三个子视图准备各自独立的挂载容器
rootElement.innerHTML = SHELL_HTML;

// 同步实例化三个视图类：全景工作台、线程模型实验室、双实例对比视图，各自接管对应的根容器
const workbench = new WorkbenchView(mustEl('view1-root'));
const lab = new LabView(mustEl('view2-root'));
const compare = new CompareView(mustEl('view3-root'));

// 当前激活的视图编号，初始默认显示视图一（全景仿真工作台）
let activeView: 1 | 2 | 3 = 1;

// 切换当前视图：更新 activeView，并同步三个根容器的 hidden 属性与三个标签按钮的 active 类、aria-selected 属性
function switchView(view: 1 | 2 | 3): void {
  activeView = view;
  const roots: Record<1 | 2 | 3, HTMLElement> = {
    1: mustEl('view1-root'),
    2: mustEl('view2-root'),
    3: mustEl('view3-root'),
  };
  for (const v of [1, 2, 3] as const) {
    // 只切换容器的 hidden 显隐属性而不销毁 DOM，因此各子视图内部已输入的内容与仿真状态全部保留
    roots[v].hidden = v !== view;
    const tab = mustEl(`tab-view${v}`);
    tab.classList.toggle('active', v === view);
    tab.setAttribute('aria-selected', v === view ? 'true' : 'false');
  }
  // 切到视图二时调用 activate 触发成本缓存补齐与首次负载采样；切到视图三时立即补绘一帧当前画面
  if (view === 2) lab.activate();
  if (view === 3) {
    // 让视图三在切回时立即补齐一次当前画面
    compare.renderFrame(lastFrameTs, 0, true);
  }
}

// 为顶部三个视图标签按钮绑定点击切换事件（非激活视图在 renderFrame 中会自动跳过计算与绘制）
mustEl('tab-view1').addEventListener('click', () => switchView(1));
mustEl('tab-view2').addEventListener('click', () => switchView(2));
mustEl('tab-view3').addEventListener('click', () => switchView(3));

// 顶栏平台胶囊展示：Electron 环境显示 Electron 版本与系统平台名，浏览器预览环境显示下载兜底说明
const platformInfo = window.simosNative?.getPlatformInfo?.();
setText(
  mustEl('platform-info'),
  platformInfo
    ? `Electron ${platformInfo.versions.electron} · ${platformInfo.platform}`
    : 'Web/Vite 预览 · 浏览器下载兜底',
);

// 自检运行标志与当前自检任务的 Promise 引用，用于多入口并发触发时的防重入保护
let selfcheckRunning = false;
let selfcheckTask: Promise<string[]> | null = null;

// 执行跨机一致性自检：展示自检弹窗、异步运行固定种子 99/100/101 自检并在完成后弹原生结果对话框
async function runSelfcheckFlow(): Promise<string[]> {
  // 无论是否在运行都先打开自检弹窗；若正在运行则直接复用已有 Promise，绝不重复启动仿真
  mustEl('selfcheck-modal').hidden = false;
  if (selfcheckRunning && selfcheckTask) return selfcheckTask;

  // 进入运行态：置运行标志、禁用两处自检按钮、更新弹窗 dataset 状态并将进度条与文案归零初始化
  selfcheckRunning = true;
  mustEl<HTMLButtonElement>('btn-selfcheck').disabled = true;
  mustEl<HTMLButtonElement>('btn-selfcheck-top').disabled = true;
  mustEl('selfcheck-modal').dataset.running = 'true';
  mustEl('selfcheck-modal').dataset.done = 'false';
  setWidthPercent(mustEl('selfcheck-progress-bar'), 0);
  setText(mustEl('selfcheck-progress-text'), '开始自检：准备固定种子 99 / 100 / 101…');
  setText(mustEl('selfcheck-results'), '自检进行中（每 200 tick 让出一次主线程，界面保持响应）…');

  // 立即执行异步自检主体并保存 Promise 引用，供运行期间的其他触发请求共享同一个执行过程
  selfcheckTask = (async () => {
    try {
      // 调用 computeSelfcheckLines（内部每 200 tick 让出主线程），进度回调里同步进度条宽度、文字与 dataset.progress
      const lines = await computeSelfcheckLines((done, total) => {
        // 计算完成百分比（total 为 0 时兜底为 0 防止除零），实时更新进度条宽度、进度文字与 dataset.progress
        const pct = total > 0 ? (done * 100) / total : 0;
        setWidthPercent(mustEl('selfcheck-progress-bar'), pct);
        setText(mustEl('selfcheck-progress-text'), `自检进度：${done} / ${total} tick（${pct.toFixed(1)}%）`);
        mustEl('selfcheck-modal').dataset.progress = String(done);
      });
      // 截取与命令行自检输出逐字对应的前 3 行结果并统一转成字符串类型
      const cleanLines = lines.slice(0, 3).map((line) => String(line));
      // 先把 3 行精确写入 DOM 并置完成态，再弹原生对话框，避免原生模态阻塞自动化读取。
      setWidthPercent(mustEl('selfcheck-progress-bar'), 100);
      setText(mustEl('selfcheck-progress-text'), '自检完成：以下 3 行与命令行 selfcheck 输出逐字一致');
      setText(mustEl('selfcheck-results'), cleanLines.join('\n'));
      mustEl('selfcheck-modal').dataset.done = 'true';

      // 在页内 DOM 已写入完成态之后再弹原生消息框；若原生弹窗抛错仅打印警告，不影响页内结果与返回值
      try {
        await showNativeDialog({
          title: 'SimOS 跨机一致性自检',
          message: cleanLines.join('\n'),
          detail: '固定种子 99 / 100 / 101，各运行标准负载 10000 tick。\n可与另一台机器命令行自检输出的 3 行直接比对。',
          type: 'info',
        });
      } catch (nativeError) {
        console.warn('[SimOS] 原生自检结果弹窗失败，已在页内显示结果：', nativeError);
      }
      // 自检成功完成，向调用方返回精确的 3 行结果文本
      return cleanLines;
    } catch (error) {
      // 自检异常分支：在弹窗内展示错误原因、弹出警告 Toast，并继续抛出原错误让上层知晓失败
      const message = error instanceof Error ? error.message : String(error);
      setText(mustEl('selfcheck-progress-text'), `自检异常终止：${message}`);
      setText(mustEl('selfcheck-results'), `自检失败：${message}`);
      showGlobalToast(`跨机一致性自检失败：${message}`, 'warning');
      throw error;
    } finally {
      // 内部 finally 兜底恢复现场：清除运行标志、更新 dataset.running 并重新启用两个自检按钮以便重试
      selfcheckRunning = false;
      mustEl('selfcheck-modal').dataset.running = 'false';
      mustEl<HTMLButtonElement>('btn-selfcheck').disabled = false;
      mustEl<HTMLButtonElement>('btn-selfcheck-top').disabled = false;
    }
  })();

  try {
    return await selfcheckTask;
  } finally {
    // 外层 finally 在任务结束后清空 Promise 引用，使下一次点击能发起全新的自检
    selfcheckTask = null;
  }
}

// 点击顶栏“一致性自检”按钮：触发完整自检流程，rejection 已由内部界面提示处理故此处静默吞掉
mustEl('btn-selfcheck-top').addEventListener('click', () => {
  void runSelfcheckFlow().catch(() => undefined);
});
// 点击自检弹窗右上角关闭按钮：仅隐藏弹窗界面，后台正在运行的自检任务继续推进
mustEl('btn-close-selfcheck').addEventListener('click', () => {
  mustEl('selfcheck-modal').hidden = true;
});
// 点击自检弹窗半透明遮罩区域（点击目标恰好为遮罩本身而非内部卡片）时关闭弹窗
mustEl('selfcheck-modal').addEventListener('click', (event) => {
  if (event.target === mustEl('selfcheck-modal')) mustEl('selfcheck-modal').hidden = true;
});
// 监听自定义全局事件 simos-open-selfcheck：供其它模块或自动化脚本以事件方式触发一致性自检
window.addEventListener('simos-open-selfcheck', () => {
  void runSelfcheckFlow().catch(() => undefined);
});
// 监听全局键盘事件：自检弹窗可见时按 Escape 键将其关闭
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !mustEl('selfcheck-modal').hidden) {
    mustEl('selfcheck-modal').hidden = true;
  }
});

// 菜单“导出实验 CSV”处理：视图三激活时导出双实例对比 CSV，其余情况导出视图一工作台 CSV
async function exportCurrentCsvFromMenu(): Promise<void> {
  try {
    // 视图三自带导出反馈提示，调用其公开导出方法后直接返回
    if (activeView === 3) {
      await compare.exportCsvPublic();
      return;
    }
    // 调用工作台 CSV 导出并按取消/成功结果显示对应 Toast（此处覆盖视图一与视图二激活场景）
    const res = await workbench.exportWorkbenchCsv();
    showGlobalToast(
      res.canceled ? '已取消导出实验 CSV' : `已导出实验 CSV：${res.filePath ?? '浏览器下载已触发'}`,
      res.canceled ? 'warning' : 'success',
    );
  } catch (error) {
    // 导出失败（如磁盘写入异常）时弹出警告 Toast，不抛出未处理的 Promise 拒绝
    showGlobalToast(`导出 CSV 失败：${error instanceof Error ? error.message : String(error)}`, 'warning');
  }
}

// 分发来自 Electron 原生菜单的动作指令字符串，把主进程菜单点击转换为前端对应操作
async function dispatchMenuAction(action: string): Promise<void> {
  switch (action) {
    case 'export-csv':
      // 导出实验 CSV：按当前激活视图分发到对比导出或工作台导出
      await exportCurrentCsvFromMenu();
      break;
    case 'export-config': {
      // 导出当前配置 JSON：调用工作台配置导出方法并反馈保存路径或取消状态，异常时弹警告
      try {
        const res = await workbench.exportConfigJson();
        showGlobalToast(
          res.canceled ? '已取消导出当前配置' : `已导出当前配置 JSON：${res.filePath ?? ''}`,
          res.canceled ? 'warning' : 'success',
        );
      } catch (error) {
        showGlobalToast(`导出配置失败：${error instanceof Error ? error.message : String(error)}`, 'warning');
      }
      break;
    }
    // 运行/暂停切换（兼容 run-pause 与 toggle-run 两个动作名）
    case 'run-pause':
    case 'toggle-run':
      workbench.toggleRunning();
      break;
    // 单步推进 10 tick（兼容 step 与 step-10 两个动作名）
    case 'step':
    case 'step-10':
      workbench.stepMain(10);
      break;
    // 复位主仿真（兼容 reset 与 reset-sim 两个动作名）
    case 'reset':
    case 'reset-sim':
      workbench.resetFromMenu();
      break;
    case 'refresh-view':
      // 刷新视图：仅重新读取内核快照刷新工作台；若当前激活的是视图二/三也同步触发其补帧/激活逻辑
      workbench.refreshNow();
      if (activeView === 2) lab.activate();
      if (activeView === 3) compare.renderFrame(lastFrameTs, 0, true);
      showGlobalToast('已重新读取最新内核快照（未整页刷新，输入框内容与焦点保持不变）', 'info');
      break;
    // 跨机一致性自检（兼容 selfcheck 与 self-fingerprint 两个动作名）
    case 'selfcheck':
    case 'self-fingerprint':
      await runSelfcheckFlow();
      break;
    // 未识别的动作字符串不做任何处理，安全忽略
    default:
      break;
  }
}

// 订阅 preload 暴露的原生菜单动作通知（非 Electron 环境为 undefined），返回取消订阅函数供卸载时清理
const unsubscribeMenu = window.simosNative?.onMenuAction((action) => {
  void dispatchMenuAction(action).catch((error) => {
    console.error('[SimOS] 菜单动作处理失败:', action, error);
  });
});

// 挂载全局调试与自动化测试接口 window.__simosApp：暴露视图切换、各内核实例获取与自检触发入口
const debugApi: SimosDebugApi = {
  switchView,
  getActiveView: () => activeView,
  getMainKernel: () => workbench.kernel,
  getLabKernel: () => lab.getLabKernel(),
  getLeftKernel: () => compare.leftKernel,
  getRightKernel: () => compare.rightKernel,
  runSelfcheck: runSelfcheckFlow,
};
window.__simosApp = debugApi;

// 主帧循环状态：上一帧时间戳（首帧用 16.67ms 兜底间隔）与 requestAnimationFrame 句柄
let lastFrameTs = 0;
let rafId = 0;

// 全局 requestAnimationFrame 循环：计算帧间隔 delta 并传给三个视图，由各自 renderFrame 按 active 标志决定是否工作
function animationFrame(ts: number): void {
  const delta = lastFrameTs > 0 ? ts - lastFrameTs : 16.67;
  lastFrameTs = ts;
  workbench.renderFrame(ts, delta, activeView === 1);
  lab.renderFrame(ts, delta, activeView === 2);
  compare.renderFrame(ts, delta, activeView === 3);
  // 注册下一帧回调形成连续渲染循环，同时保存最新句柄以便卸载时取消
  rafId = window.requestAnimationFrame(animationFrame);
}
// 启动首个 requestAnimationFrame 帧循环
rafId = window.requestAnimationFrame(animationFrame);

// 页面卸载前执行清理：退订原生菜单监听并取消未执行的动画帧回调，避免资源泄漏
window.addEventListener('beforeunload', () => {
  unsubscribeMenu?.();
  window.cancelAnimationFrame(rafId);
});
