/**
 * 本地开发启动脚本（不依赖根 package.json scripts，从任意 cwd 均可运行）：
 *  1. 启动 01 配置的 Vite dev server（127.0.0.1:5173 --strictPort）；
 *  2. 轮询 HTTP 200（最长 30s，250ms 间隔）确认就绪；
 *  3. 清除 ELECTRON_RUN_AS_NODE 后启动真实 Electron 二进制加载 electron/main.cjs。
 * 子进程退出时清理另一个子进程并透传退出码。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';

// 路径常量全部锚定脚本自身位置，不依赖调用者 cwd：rootDir 用于定位仓库根 node_modules 里的 vite 入口。
const leaderDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootDir = path.resolve(leaderDir, '..');
const DEV_URL = 'http://127.0.0.1:5173';
const viteScript = path.join(rootDir, 'node_modules', 'vite', 'bin', 'vite.js');
const viteConfig = path.join(leaderDir, 'vite.config.ts');
const electronMain = path.resolve(leaderDir, 'electron', 'main.cjs');
// 使用独立临时用户数据目录，避免开发实例与已安装实例或残留单实例锁冲突。
const userDataDir = path.join(os.tmpdir(), 'simos-dev-userdata');

// 构造干净的子进程环境变量：删除 ELECTRON_RUN_AS_NODE，防止从 VS Code/终端继承该变量后 Electron 退化成纯 Node 进程。
function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

// 轮询等待 Vite HTTP 服务返回 200：最长等待 timeoutMs，每隔 intervalMs 重试一次。
async function waitForHttpReady(url, timeoutMs = 30000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  while (Date.now() < deadline) {
    try {
      // 单次请求设置 2 秒 AbortSignal 超时，防止某次挂起连接无限期卡住导致总截止时间失效。
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) return;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      // 开发服务器尚未监听端口时连接拒绝属正常早期现象，记录错误原因后继续下一轮重试。
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`等待 Vite 开发服务器 ${url} 超时（${timeoutMs}ms），最后状态：${lastError}`);
}

export async function startDevElectron() {
  // 用当前 Node 直接运行 vite.js 启动开发服务器，避免 .bin 包装脚本在中文路径下的兼容问题。
  // --strictPort 固定 5173 端口：若端口被占用宁可立即报错退出，也绝不静默换端口导致 Electron 连错地址。
  const vite = spawn(process.execPath, [
    viteScript,
    '--config', viteConfig,
    '--host', '127.0.0.1',
    '--port', '5173',
    '--strictPort',
  ], {
    cwd: leaderDir,
    stdio: 'inherit',
    shell: false,
    env: cleanEnv(),
  });

  // 跟踪 Vite 是否已退出以及 Electron 子进程句柄，用于竞态判断与统一回收。
  let viteExited = false;
  let electron = null;

  // 幂等停止两个子进程：以 killed 标记避免重复发送终止信号。
  const stopAll = () => {
    if (electron && !electron.killed) electron.kill();
    if (!vite.killed) vite.kill();
  };

  // Vite 若提前崩溃或退出，立即杀掉 Electron，避免留下加载死链页面的空白窗口。
  vite.on('exit', (code) => {
    viteExited = true;
    if (electron && !electron.killed) {
      console.error(`[dev-electron] Vite 提前退出（code=${code}），关闭 Electron。`);
      electron.kill();
    }
  });

  // Ctrl+C（SIGINT，约定退出码 128+2=130）与系统终止（SIGTERM，128+15=143）时先清理子进程再退出。
  process.on('SIGINT', () => { stopAll(); process.exit(130); });
  process.on('SIGTERM', () => { stopAll(); process.exit(143); });

  try {
    await waitForHttpReady(DEV_URL, 30000, 250);
  } catch (err) {
    // 等待 HTTP 超时或出错时先把已启动的 Vite 子进程杀掉，防止孤儿进程占用 5173 端口。
    if (!vite.killed) vite.kill();
    throw err;
  }
  // 就绪轮询刚返回但 Vite 恰在此刻退出的竞态兜底，确认服务进程仍存活才启动 Electron。
  if (viteExited) throw new Error('Vite 在启动 Electron 前已退出');

  console.log(`[dev-electron] Vite 已就绪：${DEV_URL}，启动 Electron...`);
  // 启动真实 Electron 二进制：--disable-gpu 规避虚拟机/无头环境显卡驱动崩溃，独立 user-data-dir 隔离用户配置。
  // 同时注入 SIMOS_DEV_SERVER_URL 与 VITE_DEV_SERVER_URL，供 Electron 主进程加载页面时识别开发服务器地址。
  electron = spawn(electronPath, [
    electronMain,
    '--disable-gpu',
    `--user-data-dir=${userDataDir}`,
  ], {
    cwd: leaderDir,
    stdio: 'inherit',
    shell: false,
    env: cleanEnv({
      SIMOS_DEV_SERVER_URL: DEV_URL,
      VITE_DEV_SERVER_URL: DEV_URL,
    }),
  });

  // 正常关闭窗口退出时连带关闭 Vite 并透传 Electron 退出码（被信号终止无退出码时回退 0）。
  electron.on('exit', (code) => {
    if (!vite.killed) vite.kill();
    process.exit(code ?? 0);
  });
  // 二进制缺失等 spawn 失败走 error 事件：清理 Vite 并打印错误后以退出码 1 失败结束。
  electron.on('error', (err) => {
    if (!vite.killed) vite.kill();
    console.error('[dev-electron] Electron 启动失败：', err);
    process.exit(1);
  });
}

// 仅命令行直接执行本脚本时自动启动；被其他脚本 import 以编程方式调用时保持静默不自动 spawn。
const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  startDevElectron().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
