/**
 * 组长工作区开发启动脚本。
 *
 * 该脚本只管理组长目录内的 Vite 和 Electron 进程，不修改仓库根目录配置。
 * 依赖从仓库根目录 node_modules 解析，运行前需要完成 Electron 二进制下载。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const leaderDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Electron 主进程和 Vite 根都固定到组长目录，根目录只提供共享依赖。
const rootDir = path.resolve(leaderDir, '..');
// Windows 的 .cmd shim 交给 child_process.spawn 时可能触发 EINVAL。
// 直接调用当前 Node 和真实 Electron 二进制，绕过 npm/electron.cmd 包装层。
const nodeCommand = process.execPath;
const viteScript = path.join(rootDir, 'node_modules', 'vite', 'bin', 'vite.js');
const electronCommand = process.platform === 'win32'
  ? path.join(rootDir, 'node_modules', 'electron', 'dist', 'electron.exe')
  : path.join(rootDir, 'node_modules', 'electron', 'dist', 'electron');

// 先启动 Vite 开发服务器，Electron 通过固定地址加载页面。
const vite = spawn(nodeCommand, [viteScript, '--config', path.join(leaderDir, 'vite.config.ts'), '--host', '127.0.0.1'], {
  cwd: rootDir,
  stdio: 'inherit',
  shell: false,
  env: { ...process.env },
});

// Electron 运行组长目录的主进程，不创建子目录级 node_modules。
const electron = spawn(electronCommand, [path.join(leaderDir, 'electron', 'main.cjs')], {
  cwd: rootDir,
  stdio: 'inherit',
  shell: false,
  env: { ...process.env, VITE_DEV_SERVER_URL: 'http://127.0.0.1:5173' },
});

function stop() {
  // 任一子进程结束时清理另一个进程，避免开发服务器孤留后台。
  if (!vite.killed) vite.kill();
  if (!electron.killed) electron.kill();
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
electron.on('exit', stop);
