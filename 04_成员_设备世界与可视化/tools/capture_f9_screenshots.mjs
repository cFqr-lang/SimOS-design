#!/usr/bin/env node
/**
 * F9 可复现截图驱动。
 *
 * 先启动 `npm run dev`，再启动带 `--remote-debugging-port=9222` 的 Edge/Chromium，
 * 最后运行本脚本。脚本只通过页面公开控件和 DOM 状态取景，不修改任何仿真算法或数据。
 * 所有截图由浏览器原始 1920×1080 画布无损输出，不缩放、二次压缩或叠加水印。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '../results/screenshots');
const PORT = Number(process.env.SIMOS_CDP_PORT || 9222);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (!msg.id) return;
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(`${waiter.method}: ${msg.error.message}`));
      else waiter.resolve(msg.result);
    });
  }

  async open() {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result.value;
  }
}

async function connectPage() {
  const targets = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json());
  const target = targets.find((t) => t.type === 'page' && t.url.includes('127.0.0.1:5173'));
  if (!target) throw new Error(`未找到 http://127.0.0.1:5173 页面；请先启动 Vite 与远程调试浏览器`);
  const cdp = new CdpClient(target.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false,
    screenWidth: 1920, screenHeight: 1080,
  });
  return cdp;
}

async function waitUntil(cdp, expression, label, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cdp.eval(`Boolean(${expression})`)) return;
    await sleep(100);
  }
  throw new Error(`等待超时：${label}`);
}

async function click(cdp, selector) {
  const ok = await cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.click();
    return true;
  })()`);
  if (!ok) throw new Error(`控件不存在：${selector}`);
}

async function change(cdp, selector, value, eventName = 'change') {
  const ok = await cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.value = ${JSON.stringify(String(value))};
    el.dispatchEvent(new Event(${JSON.stringify(eventName)}, { bubbles: true }));
    return true;
  })()`);
  if (!ok) throw new Error(`控件不存在：${selector}`);
}

async function screenshot(cdp, name) {
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png', fromSurface: true, captureBeyondViewport: false,
  });
  const file = path.join(OUT, name);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  console.log(`saved ${path.relative(process.cwd(), file)}`);
}

async function view1FastForward(cdp, target) {
  await click(cdp, '#btn-open-v1-actions');
  await change(cdp, '#ff-target-input', target, 'input');
  await click(cdp, '#btn-fast-forward');
  // 快进过程保持弹窗关闭，避免进度 Toast/遮罩污染最终画面。
  await click(cdp, '#btn-close-v1-actions');
  await waitUntil(cdp, `Number(document.querySelector('#v1-tick')?.textContent) >= ${target}`,
    `视图一快进到 ${target}`, 60000);
  await waitUntil(cdp, `document.querySelector('#ff-progress-track')?.hidden === true`, '快进结束', 60000);
  // 快进成功会自动弹 3.8 秒全局 Toast；等它自然隐藏后再取景，
  // 防止右下提示遮住底部 FreePool/OOM 指标条。
  await waitUntil(cdp, `document.querySelector('#global-toast')?.hidden === true`, '快进提示条隐藏', 10000);
  await sleep(100);
}

async function configureView1(cdp, scenario, policy) {
  await click(cdp, '#btn-open-v1-settings');
  await change(cdp, '#cfg-scenario', scenario);
  await change(cdp, '#cfg-policy', policy);
  await click(cdp, '#btn-done-v1-settings');
  await waitUntil(cdp, `document.querySelector('#v1-cfg-summary')?.textContent.includes(${JSON.stringify(policy)})`,
    `视图一配置 ${scenario}/${policy}`);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const cdp = await connectPage();
  await cdp.send('Page.bringToFront');
  // 禁用鼠标位置产生的矩阵 tooltip；自动化只调用 click()，不移动真实指针。
  await cdp.eval(`document.querySelector('#matrix-tooltip') && (document.querySelector('#matrix-tooltip').hidden = true)`);
  // 脚本可重复运行：先关闭上次可能遗留的弹窗，再把视图一显式复位到任务书指定的 S1/G4。
  await cdp.eval(`document.querySelectorAll('.modal-backdrop').forEach((el) => { el.hidden = true; })`);

  // 1. 视图一 S1 全景：默认 G4/K=3，快进到稳定混合态后定格。
  await click(cdp, '#tab-view1');
  await configureView1(cdp, 'S1', 'G4_OURS');
  await view1FastForward(cdp, 1200);
  await screenshot(cdp, 'shot_01_s1_overview.png');

  // 2. 视图一 S2 单实例对照：同种子、同 tick，只改变策略组。
  await configureView1(cdp, 'S2', 'G1_FF');
  await view1FastForward(cdp, 1200);
  await screenshot(cdp, 'shot_02a_s2_g1.png');
  await configureView1(cdp, 'S2', 'G4_OURS');
  await view1FastForward(cdp, 1200);
  await screenshot(cdp, 'shot_02b_s2_g4.png');

  // 3. 视图二 I/O 阻塞：KLT 与 ULT 在同一布局、同一观察方法下各取一帧。
  await click(cdp, '#tab-view2');
  await sleep(2500);
  await change(cdp, '#lab-model-select', 'KLT');
  await cdp.eval(`document.querySelector('#btn-lab-io-block').click();
                  if (document.querySelector('#btn-lab-run-pause').textContent.includes('暂停'))
                    document.querySelector('#btn-lab-run-pause').click();`);
  await sleep(200);
  await screenshot(cdp, 'shot_03a_klt.png');
  await change(cdp, '#lab-model-select', 'ULT');
  await cdp.eval(`document.querySelector('#btn-lab-io-block').click();
                  if (document.querySelector('#btn-lab-run-pause').textContent.includes('暂停'))
                    document.querySelector('#btn-lab-run-pause').click();`);
  await sleep(200);
  await screenshot(cdp, 'shot_03b_ult.png');

  // 4. 自检结果：等待页内数据状态变为完成，再取完整三组指纹。
  await click(cdp, '#tab-view1');
  await click(cdp, '#btn-selfcheck-top');
  await waitUntil(cdp, `document.querySelector('#selfcheck-modal')?.dataset.done === 'true'`,
    '跨机一致性自检完成', 90000);
  await sleep(250);
  await screenshot(cdp, 'shot_05_selfcheck_fingerprints.png');
  const selfcheckText = await cdp.eval(`document.querySelector('#selfcheck-results').textContent`);
  fs.writeFileSync(path.join(OUT, 'selfcheck_ui_output.txt'), `${selfcheckText}\n`, 'utf8');
  await click(cdp, '#btn-close-selfcheck');

  // 5. 视图三策略/参数面板：先步进得到真实矩阵与曲线，再打开自主微调弹窗。
  await click(cdp, '#tab-view3');
  await sleep(700);
  for (let i = 0; i < 8; i += 1) await click(cdp, '#btn-v3-step');
  await sleep(400);
  await screenshot(cdp, 'shot_04b_view3_runtime.png');
  await click(cdp, '#btn-open-v3-settings');
  await sleep(250);
  await screenshot(cdp, 'shot_04_view3_policy_panel.png');

  cdp.ws.close();
  console.log('F9 browser screenshots complete');
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
