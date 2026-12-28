/**
 * SimOS 渲染进程入口。
 *
 * 当前入口提供可运行的最小工作台，所有状态来自组长 Kernel 的只读快照。
 * 原生菜单通过 preload 的 onMenuAction 进入这里，再调用同一组控制函数。
 */
import { createKernel, Kernel } from '../core/kernel';
import { toUiSnapshot, UiSnapshot } from './snapshot_adapter';
import './style.css';

declare global {
  interface Window {
    simosNative: {
      saveTextFile(payload: { defaultName?: string; content: string; filterName?: string; extensions?: string[] }): Promise<{ ok: boolean; canceled?: boolean; filePath?: string }>;
      onMenuAction(callback: (action: string) => void): () => void;
    };
  }
}

const rootElement = document.querySelector<HTMLDivElement>('#app');
// 页面入口缺失时立即失败，避免把错误隐藏成空白窗口。
if (!rootElement) throw new Error('找不到 #app 根节点');
const root: HTMLDivElement = rootElement;

let kernel: Kernel = createKernel({ rootSeed: 20261227 });
// 初始工作台使用固定种子和固定 PID，确保启动画面可复现。
kernel.createProcess('demo', 1, 4);

function render(snapshot: UiSnapshot): void {
  // 每次渲染都从只读快照重建视图，避免 DOM 持有内核对象。
  root.innerHTML = `
    <main class="simos-shell">
      <header class="simos-header">
        <div>
          <p class="eyebrow">SIMOS / KERNEL WORKBENCH</p>
          <h1>可视化操作系统仿真平台</h1>
        </div>
        <div class="status">TICK <strong>${snapshot.tick}</strong></div>
      </header>
      <section class="toolbar">
        <button data-action="toggle-run">运行 / 暂停</button>
        <button data-action="step-10">单步 10 tick</button>
        <button data-action="reset-sim">复位当前场景</button>
        <button data-action="export-config">导出当前快照</button>
      </section>
      <section class="dashboard">
        <article class="card"><span>进程</span><strong>${snapshot.processCount}</strong></article>
        <article class="card"><span>运行 KSE</span><strong>${snapshot.runningKseCount}</strong></article>
        <article class="card"><span>公共空闲页</span><strong>${snapshot.freePoolFrames}</strong></article>
        <article class="card"><span>分配次数</span><strong>${snapshot.metrics.allocCount}</strong></article>
      </section>
      <section class="panel">
        <div class="panel-heading"><h2>页片池快照</h2><span>固定容量 4096 页</span></div>
        <div class="frame-grid">${snapshot.owner.slice(0, 256).map((owner) => `<i class="frame frame-${owner < 0 ? 'free' : owner}"></i>`).join('')}</div>
      </section>
    </main>
  `;

  // 按钮动作与原生菜单共用 dispatchAction，避免两套控制逻辑分叉。
  root.querySelectorAll<HTMLButtonElement>('[data-action]').forEach((button) => {
    button.addEventListener('click', () => dispatchAction(button.dataset.action ?? ''));
  });
}

function dispatchAction(action: string): void {
  // 菜单和按钮只传递语义动作，所有状态修改集中在这里。
  if (action === 'step-10') {
    // 单步用于演示和调试，固定推进 10 个虚拟 tick。
    kernel.step(10);
    render(toUiSnapshot(kernel.snapshot()));
    return;
  }

  if (action === 'reset-sim') {
    // 复位创建全新的 Kernel，避免旧状态残留。
    kernel = createKernel({ rootSeed: 20261227 });
    kernel.createProcess('demo', 1, 4);
    render(toUiSnapshot(kernel.snapshot()));
    return;
  }

  if (action === 'export-config') {
    // 导出只序列化 UI 快照，再交给 preload 打开原生保存对话框。
    const content = JSON.stringify(toUiSnapshot(kernel.snapshot()), null, 2);
    void window.simosNative.saveTextFile({ defaultName: 'simos-snapshot.json', content, filterName: 'JSON 文件', extensions: ['json'] });
    return;
  }

  if (action === 'toggle-run') {
    // 当前基线用单 tick 响应运行动作，后续可替换成定时器循环。
    kernel.step(1);
    render(toUiSnapshot(kernel.snapshot()));
  }
}

window.simosNative.onMenuAction(dispatchAction);
render(toUiSnapshot(kernel.snapshot()));
