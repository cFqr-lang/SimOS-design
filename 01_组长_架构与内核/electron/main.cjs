/**
 * SimOS Electron 主进程入口。
 *
 * 主进程只负责桌面容器能力和应用生命周期，不直接实现仿真算法。它的职责包括：
 * 1. 创建并管理 BrowserWindow。
 * 2. 配置 preload、contextIsolation 和渲染进程安全边界。
 * 3. 设置原生菜单，并把菜单操作转发给渲染进程。
 * 4. 通过受限 IPC 为界面提供文件保存对话框。
 * 5. 区分 Vite 开发服务器和生产构建产物的加载路径。
 *
 * 仿真内核仍然位于 src/core，并由渲染进程或无头 Node 运行器调用。
 * main.cjs 不应 import 仿真内核，也不应把 Node API 直接暴露给页面脚本。
 */
'use strict';

const { app, BrowserWindow, Menu, dialog, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const WINDOW_TITLE = 'SimOS — 可视化操作系统仿真平台';
const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL;
const SHOULD_OPEN_DEVTOOLS = process.env.ELECTRON_OPEN_DEVTOOLS === '1';

// 主窗口引用用于单实例处理、菜单动作转发和 IPC 请求来源校验。
let mainWindow = null;

/**
 * 返回 preload 脚本路径。
 *
 * preload 运行在 Electron 提供的隔离环境中。页面只能使用 preload 通过
 * contextBridge 暴露的最小 API，不能直接 require electron 或访问文件系统。
 */
function getPreloadPath() {
  return path.join(__dirname, 'preload.cjs');
}

/**
 * 返回生产环境中 Vite 生成的 HTML 入口。
 *
 * main.cjs 位于 electron/ 目录，因此生产入口位于它的上一级目录下的 dist/。
 */
function getRendererEntryPath() {
  return path.resolve(__dirname, '..', 'dist', 'index.html');
}

/**
 * 校验 IPC 请求是否来自当前 SimOS 主窗口。
 *
 * ipcMain.handle 会接收所有渲染进程发来的调用。即使当前应用只有一个窗口，
 * 也要检查 event.sender，避免未来新增窗口或外部 WebContents 后扩大文件写入权限。
 */
function assertTrustedSender(event) {
  const senderWindow = BrowserWindow.fromWebContents(event.sender);
  if (!senderWindow || senderWindow !== mainWindow) {
    throw new Error('拒绝来自非 SimOS 主窗口的 IPC 请求');
  }
}

/**
 * 规范化保存对话框的默认文件名。
 *
 * 只保留 basename，避免把渲染进程传入的目录片段直接作为保存路径使用。
 * 用户仍然可以在原生保存对话框中选择最终目录和文件名。
 */
function normalizeDefaultName(defaultName) {
  if (typeof defaultName !== 'string' || defaultName.trim() === '') {
    return 'simos-export.csv';
  }

  const basename = path.basename(defaultName.trim());
  return basename || 'simos-export.csv';
}

/**
 * 规范化保存对话框的扩展名列表。
 *
 * Electron 的 filters.extensions 应该接收不带点号的扩展名。这里同时限制字符集
 * 和数量，防止界面层把任意字符串传入原生对话框配置。
 */
function normalizeExtensions(extensions) {
  if (!Array.isArray(extensions)) {
    return ['csv'];
  }

  const normalized = extensions
    .filter((extension) => typeof extension === 'string')
    .map((extension) => extension.trim().replace(/^\./, '').toLowerCase())
    .filter((extension) => /^[a-z0-9]+$/.test(extension));

  return normalized.length > 0 ? normalized.slice(0, 8) : ['csv'];
}

/**
 * 限制文件类型筛选器标题的长度和类型。
 */
function normalizeFilterName(filterName) {
  return typeof filterName === 'string' && filterName.trim() !== ''
    ? filterName.trim().slice(0, 80)
    : 'SimOS 数据文件';
}

/**
 * 创建 SimOS 主窗口。
 *
 * 开发模式通过 VITE_DEV_SERVER_URL 加载 Vite 服务，生产模式加载 dist/index.html。
 * `show: false` 配合 ready-to-show 可以避免窗口在页面尚未绘制时短暂白屏。
 */
function createWindow() {
  const window = new BrowserWindow({
    width: 1520,
    height: 960,
    minWidth: 1280,
    minHeight: 800,
    show: false,
    title: WINDOW_TITLE,
    backgroundColor: '#0B1020',
    autoHideMenuBar: false,
    webPreferences: {
      // preload 是页面访问原生能力的唯一入口。
      preload: getPreloadPath(),
      // 页面脚本和主进程上下文隔离，避免网页代码直接取得 Node 环境。
      contextIsolation: true,
      // 渲染进程禁止直接使用 require、process 和文件系统。
      nodeIntegration: false,
      // 开启 Chromium 沙箱，进一步限制渲染进程的系统权限。
      sandbox: true,
      // 生产包默认关闭开发者工具，调试时通过环境变量显式开启。
      devTools: !app.isPackaged || SHOULD_OPEN_DEVTOOLS,
    },
  });

  mainWindow = window;

  // 页面第一次完成绘制后再显示窗口，减少启动白屏观感。
  window.once('ready-to-show', () => {
    window.show();
  });

  window.on('closed', () => {
    if (mainWindow === window) {
      mainWindow = null;
    }
  });

  // SimOS 使用原生菜单和 preload 通信，不允许页面自行创建外部窗口。
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // 只在开发模式并且配置了 Vite 地址时连接开发服务器。
  // 生产环境始终从本地打包产物加载，保持离线可运行。
  const loadPromise = DEV_SERVER_URL && !app.isPackaged
    ? window.loadURL(DEV_SERVER_URL)
    : loadPackagedRenderer(window);

  loadPromise.catch((error) => {
    showStartupError(window, error);
  });

  if (SHOULD_OPEN_DEVTOOLS) {
    window.webContents.openDevTools({ mode: 'detach' });
  }

  return window;
}

/**
 * 加载生产构建产物。
 *
 * 在入口不存在时主动抛错，而不是让 BrowserWindow 留在空白页面，方便定位漏跑
 * `npm run build` 或打包文件缺失问题。
 */
async function loadPackagedRenderer(window) {
  const entryPath = getRendererEntryPath();

  if (!fs.existsSync(entryPath)) {
    throw new Error(`找不到渲染进程入口文件：${entryPath}\n请先执行 npm run build。`);
  }

  return window.loadFile(entryPath);
}

/**
 * 把启动加载错误显示给用户，并关闭无法使用的窗口。
 */
function showStartupError(window, error) {
  const detail = error instanceof Error ? error.message : String(error);

  dialog.showMessageBox(window, {
    type: 'error',
    title: 'SimOS 启动失败',
    message: 'SimOS 无法加载界面。',
    detail,
    buttons: ['退出'],
  }).finally(() => {
    if (!window.isDestroyed()) {
      window.close();
    }
  });
}

/**
 * 向当前渲染进程发送统一的原生菜单动作名称。
 *
 * 页面按钮和原生菜单最终都应调用同一组控制函数，避免两套状态逻辑逐渐分叉。
 */
function sendMenuAction(action) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('menu-action', action);
  }
}

/**
 * 创建 SimOS 原生菜单。
 *
 * 菜单项只发送语义化动作字符串，不直接修改仿真状态。状态修改由渲染层调用
 * Kernel 控制接口完成，这样菜单和页面按钮可以共享同一套业务入口。
 */
function buildApplicationMenu() {
  return Menu.buildFromTemplate([
    {
      label: '文件',
      submenu: [
        // 导出内容由渲染进程生成，主进程只负责原生保存对话框和文件写入。
        {
          label: '导出实验汇总 CSV',
          click: () => sendMenuAction('export-csv'),
        },
        {
          label: '导出当前仿真配置',
          click: () => sendMenuAction('export-config'),
        },
        { type: 'separator' },
        { role: 'quit', label: '退出' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '刷新视图' },
        { role: 'togglefullscreen', label: '全屏切换' },
        { role: 'resetZoom', label: '恢复缩放' },
      ],
    },
    {
      label: '仿真',
      submenu: [
        // 这些动作由 src/ui/main.ts 订阅并映射到当前仿真控制器。
        {
          label: '运行 / 暂停',
          click: () => sendMenuAction('toggle-run'),
        },
        {
          label: '单步 10 tick',
          click: () => sendMenuAction('step-10'),
        },
        {
          label: '复位当前场景',
          click: () => sendMenuAction('reset-sim'),
        },
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '跨机一致性自检',
          click: () => sendMenuAction('self-fingerprint'),
        },
        {
          label: '关于 SimOS',
          click: () => {
            if (!mainWindow || mainWindow.isDestroyed()) {
              return;
            }

            dialog.showMessageBox(mainWindow, {
              title: '关于 SimOS',
              message: 'SimOS 可视化操作系统仿真平台',
              detail: 'v1.0.0\n零预留共享页片池 · 寿命标签主观分流 · 全形态进程线程仿真',
              buttons: ['确定'],
            });
          },
        },
      ],
    },
  ]);
}

/**
 * 注册主进程提供给 preload 的 IPC 处理器。
 *
 * 目前只提供文本文件保存能力。主进程不接收任意路径直接写盘，先弹出原生保存
 * 对话框，再使用用户确认后的 filePath 写入内容。
 */
function registerIpcHandlers() {
  ipcMain.handle('simos:save-text-file', async (event, payload) => {
    // 文件写入是高权限操作，先校验调用来源和参数类型。
    assertTrustedSender(event);

    if (!payload || typeof payload !== 'object') {
      throw new TypeError('导出数据必须是对象');
    }

    if (typeof payload.content !== 'string') {
      throw new TypeError('导出内容必须是字符串');
    }

    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    // 通过原生对话框取得用户确认的路径，页面不能静默覆盖任意文件。
    const result = await dialog.showSaveDialog(senderWindow, {
      title: '导出仿真数据文件',
      defaultPath: normalizeDefaultName(payload.defaultName),
      filters: [{
        name: normalizeFilterName(payload.filterName),
        extensions: normalizeExtensions(payload.extensions),
      }],
    });

    if (result.canceled || !result.filePath) {
      // 用户取消时返回结构化结果，界面可以安静地结束导出流程。
      return { ok: false, canceled: true };
    }

    // 只写入已经由用户在原生对话框确认的路径。
    await fs.promises.writeFile(result.filePath, payload.content, 'utf8');
    return { ok: true, filePath: result.filePath };
  });
}

// Electron 允许应用启动多个实例。SimOS 保持单实例，第二次启动只激活已有窗口。
const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return;
    }

    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.focus();
  });

  // app.whenReady 之后才能安全创建 BrowserWindow、设置菜单并注册窗口相关能力。
  app.whenReady().then(() => {
    registerIpcHandlers();
    Menu.setApplicationMenu(buildApplicationMenu());
    createWindow();

    app.on('activate', () => {
      // macOS 点击 Dock 图标时，如果所有窗口都已关闭，重新创建主窗口。
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  }).catch((error) => {
    // 初始化失败时退出，避免进程留在无窗口、不可操作的状态。
    console.error('SimOS 主进程启动失败', error);
    app.quit();
  });

  app.on('window-all-closed', () => {
    // macOS 通常保留应用进程，Windows/Linux 关闭最后一个窗口时退出应用。
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
