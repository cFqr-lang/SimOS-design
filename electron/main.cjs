/**
 * SimOS Electron 主进程：原生窗口、中文菜单、受限 IPC 与生命周期管理。
 */
'use strict';

const { app, BrowserWindow, Menu, dialog, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

// 窗口默认标题常量（严格对齐设计方案 §2.1、§9.3）与主窗口实例引用（窗口销毁后需置空或判活）
const WINDOW_TITLE = 'SimOS — 可视化操作系统仿真平台';
let mainWindow = null;

// 选择菜单动作或模态对话框的目标窗口：优先主窗口，其次当前聚焦窗口，再次现存窗口列表第一个，都没有则返回 null
function getTargetWindow() {
  // 主窗口引用非空且未销毁时优先使用主窗口
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  // 主窗口不可用时回退到当前获得系统焦点的窗口
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && !focused.isDestroyed()) return focused;
  // 最后兜底取当前所有未关闭窗口数组的第一个元素
  const all = BrowserWindow.getAllWindows();
  return all.length > 0 ? all[0] : null;
}

// 向目标窗口渲染进程发送 menu-action IPC 通知，由 preload 桥接转交给页面订阅者
function sendMenuAction(action) {
  const win = getTargetWindow();
  if (win && !win.isDestroyed()) win.webContents.send('menu-action', action);
}

// 若目标窗口存在且未销毁则对该窗口执行回调 fn（用于缩放倍率调整、弹出关于对话框等直接窗口操作）
function withWindow(fn) {
  const win = getTargetWindow();
  if (win && !win.isDestroyed()) fn(win);
}

// 清洗默认文件名：非字符串或纯空白回退 simos-export.csv；用 path.basename 剥掉目录部分防止路径穿越
function normalizeDefaultName(value) {
  if (typeof value !== 'string' || value.trim() === '') return 'simos-export.csv';
  // basename 去掉用户传入值中可能夹带的 ../ 或绝对路径前缀，只保留纯文件名
  return path.basename(value.trim()) || 'simos-export.csv';
}

// 清洗扩展名列表：仅接受数组，去空格和开头点号后转小写，只放行 1~10 位字母数字，最多保留 8 个
function normalizeExtensions(values, fallback) {
  if (!Array.isArray(values)) return fallback;
  const list = values
    .filter((item) => typeof item === 'string')
    .map((item) => item.trim().replace(/^\./, '').toLowerCase())
    .filter((item) => /^[a-z0-9]{1,10}$/.test(item));
  // 清洗后非空则截取最多前 8 个扩展名；若全部被规则过滤掉则回退到调用方给定的默认扩展名列表
  return list.length > 0 ? list.slice(0, 8) : fallback;
}

// 规范化另存为文件过滤器：优先处理 filters 数组，为空或全非法时兼容旧版 filterName + extensions 扁平字段
function normalizeFilters(payload) {
  if (Array.isArray(payload.filters) && payload.filters.length > 0) {
    const filters = payload.filters
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        // 过滤器显示名截断到最长 80 字符并提供兜底文案，扩展名统一走白名单清洗
        name: typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 80) : 'SimOS 文件',
        extensions: normalizeExtensions(item.extensions, ['csv']),
      }));
    if (filters.length > 0) return filters;
  }
  // 兼容旧版调用方式：用单个 filterName 与 extensions 拼装出单元素过滤器数组
  const legacyName = typeof payload.filterName === 'string' ? payload.filterName : 'SimOS 文件';
  return [{ name: legacyName, extensions: normalizeExtensions(payload.extensions, ['csv']) }];
}

  // 创建主窗口：默认 1520x960（最小 1280x800），初始隐藏待首屏就绪后再显示，配置严格隔离的 webPreferences
  function createWindow() {
  const win = new BrowserWindow({
    width: 1520,
    height: 960,
    minWidth: 1280,
    minHeight: 800,
    show: false,
    title: WINDOW_TITLE,
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    backgroundColor: '#0B1020',
    autoHideMenuBar: false,
    // 安全核心配置：contextIsolation=true 隔离预加载与页面上下文，nodeIntegration=false 禁止页面直接访问 Node API
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });

  // 保存主窗口全局引用，便于后续菜单动作与 IPC 找到目标窗口
  mainWindow = win;

  // 首屏内容 ready-to-show 后再显示窗口避免白屏闪烁；同时设置 4 秒兜底定时器防止异常情况下窗口永不显示
  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) win.show();
  });
  const showFallbackTimer = setTimeout(() => {
    if (!win.isDestroyed() && !win.isVisible()) win.show();
  }, 4000);
  // 若运行环境支持 unref 则调用之，使该兜底定时器不会单独拖住主进程退出
  if (typeof showFallbackTimer.unref === 'function') showFallbackTimer.unref();

  // 窗口关闭时清理兜底定时器，并仅在 mainWindow 仍指向本窗口时将其清空
  win.on('closed', () => {
    clearTimeout(showFallbackTimer);
    if (mainWindow === win) mainWindow = null;
  });

  // 安全加固：禁止页面内通过 window.open 等打开新窗口；拦截 will-navigate 阻止跳转到不同源或非法 URL 的站点
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    const currentUrl = win.webContents.getURL();
    try {
      if (!currentUrl || new URL(url).origin !== new URL(currentUrl).origin) event.preventDefault();
    } catch {
      event.preventDefault();
    }
  });

  // 开发模式下加载环境变量指定的 Vite 开发服务器 URL，生产模式下加载打包后的本地 dist/index.html
  const devUrl = process.env.SIMOS_DEV_SERVER_URL || process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    // 开发服务器加载失败时把错误输出到主进程控制台，便于排查 Vite 未启动等问题
    win.loadURL(devUrl).catch((error) => console.error('[SimOS] loadURL failed:', error));
  } else {
    win.loadFile(path.resolve(__dirname, '../dist/index.html')).catch((error) => {
      console.error('[SimOS] loadFile failed:', error);
    });
  }

  // 仅当显式设置环境变量 SIMOS_OPEN_DEVTOOLS=1 时才自动打开分离式开发者工具窗口
  if (process.env.SIMOS_OPEN_DEVTOOLS === '1') {
    win.webContents.openDevTools({ mode: 'detach' });
  }
  return win;
}

// 构建中文原生应用菜单模板：文件、视图、仿真、帮助四组菜单项，快捷键与点击行为在此集中声明
function buildApplicationMenu() {
  // 菜单文案与动作名严格对齐设计方案 §9.3（export-csv/export-config/toggle-run/step-10/reset-sim/self-fingerprint）
  // 及 §10.5 菜单验收项名称；前端订阅端对这些标准动作名已做完整分发。
  return Menu.buildFromTemplate([
    {
      label: '文件',
      submenu: [
        // 导出实验汇总 CSV（Ctrl/Cmd+S）：发送标准动作 export-csv 给渲染进程处理
        {
          label: '导出实验汇总 CSV',
          accelerator: 'CmdOrCtrl+S',
          click: () => sendMenuAction('export-csv'),
        },
        // 导出当前配置（Ctrl/Cmd+Shift+S）与原生退出菜单项
        {
          label: '导出当前仿真配置',
          accelerator: 'CmdOrCtrl+Shift+S',
          click: () => sendMenuAction('export-config'),
        },
        { type: 'separator' },
        { label: '退出', role: 'quit' },
      ],
    },
    {
      label: '视图',
      submenu: [
        // 全屏切换使用 Electron 内置角色 role='togglefullscreen'
        { label: '全屏切换', role: 'togglefullscreen', accelerator: 'F11' },
        {
          // 放大页面缩放倍率：每次加 0.1 并用 toFixed(2) 消除浮点误差，上限夹取为 2 倍
          label: '放大',
          accelerator: 'CmdOrCtrl+=',
          click: () => withWindow((win) => {
            const z = win.webContents.getZoomFactor();
            win.webContents.setZoomFactor(Math.min(2, Number((z + 0.1).toFixed(2))));
          }),
        },
        {
          // 缩小页面缩放倍率：每次减 0.1，下限夹取为 0.5 倍防止缩得太小无法阅读
          label: '缩小',
          accelerator: 'CmdOrCtrl+-',
          click: () => withWindow((win) => {
            const z = win.webContents.getZoomFactor();
            win.webContents.setZoomFactor(Math.max(0.5, Number((z - 0.1).toFixed(2))));
          }),
        },
        {
          // 恢复缩放：一键恢复 1.0 原始倍率（快捷键 Ctrl/Cmd+0）
          label: '恢复缩放',
          accelerator: 'CmdOrCtrl+0',
          click: () => withWindow((win) => win.webContents.setZoomFactor(1)),
        },
        { type: 'separator' },
        {
          // 刷新视图（Ctrl/Cmd+R）：发送局部刷新动作而非整页 reload，保留输入内容与键盘焦点
          label: '刷新视图',
          accelerator: 'CmdOrCtrl+R',
          click: () => sendMenuAction('refresh-view'),
        },
      ],
    },
    {
      // 仿真菜单：F5 运行/暂停、F10 单步 10 tick、F12 复位当前场景，全部按 §9.3 标准动作名转发
      label: '仿真',
      submenu: [
        {
          label: '运行 / 暂停',
          accelerator: 'F5',
          click: () => sendMenuAction('toggle-run'),
        },
        {
          label: '单步 10 tick',
          accelerator: 'F10',
          click: () => sendMenuAction('step-10'),
        },
        {
          label: '复位当前场景',
          accelerator: 'F12',
          click: () => sendMenuAction('reset-sim'),
        },
      ],
    },
    {
      // 帮助菜单：跨机一致性自检转发标准动作 self-fingerprint；“关于 SimOS”弹出原生说明对话框
      label: '帮助',
      submenu: [
        {
          label: '跨机一致性自检',
          click: () => sendMenuAction('self-fingerprint'),
        },
        {
          label: '关于 SimOS',
          click: () => withWindow((win) => {
            // 组装多行关于说明文本（版本信息、寿命感知内存与全形态线程特性）并显示原生模态消息框
            void dialog.showMessageBox(win, {
              type: 'info',
              title: '关于 SimOS',
              message: 'SimOS 可视化操作系统仿真平台 v1.0.0',
              detail: [
                '基于 SimOS v2.5.5 详细设计方案实现（桌面交付版本 v1.0.0）。',
                `Electron ${process.versions.electron} / Chromium ${process.versions.chrome}`,
                '特性：零预留公共 FreePool · K=2/3/5 寿命区份额伸缩 · G3 配额/全局混放防误导染色 · 半满页合并腾空动效',
                '策略：寿命标签主观路由、在线滑窗画像、行为先验与代码上下文聚簇（G1/G2/G3/G6/G4 与 A1~A5 对照）',
                '全形态线程：KTHREAD / KLT / ULT / LWP 静态 M:N / 协程 Fiber 三层映射与连带阻塞实验。',
              ].join('\n'),
              buttons: ['确定'],
            });
          }),
        },
      ],
    },
  ]);
}

// 注册渲染进程可调用的受限 IPC 处理器：仅开放文本保存与原生消息框两个通道，并对参数做校验和白名单收敛
function registerIpcHandlers() {
  ipcMain.handle('simos:save-text-file', async (event, payload) => {
    // 严格校验入参：必须是对象且 content 字段为字符串，否则抛 TypeError 拒绝后续文件写入
    if (!payload || typeof payload !== 'object' || typeof payload.content !== 'string') {
      throw new TypeError('save-text-file 参数无效');
    }
    // 定位发起请求的渲染窗口作为模态父窗口（找不到则回退目标窗口），让另存为对话框依附在正确窗口上
    const senderWin = BrowserWindow.fromWebContents(event.sender) || getTargetWindow();
    const options = {
      title: '导出 SimOS 数据文件',
      defaultPath: normalizeDefaultName(payload.defaultName),
      filters: normalizeFilters(payload),
    };
    // 有父窗口时用模态版本 showSaveDialog，无父窗口时用独立对话框版本
    const result = senderWin
      ? await dialog.showSaveDialog(senderWin, options)
      : await dialog.showSaveDialog(options);
    // 用户取消对话框或未得到有效文件路径时不写盘，直接返回 canceled=true
    if (result.canceled || !result.filePath) return { canceled: true, ok: false };
    // 以 UTF-8 编码把文本同步写入用户选定的文件，成功后返回 ok=true 与实际写入路径
    fs.writeFileSync(result.filePath, payload.content, 'utf8');
    return { canceled: false, ok: true, filePath: result.filePath };
  });

  ipcMain.handle('simos:show-message', async (event, payload) => {
    // 入参容错：payload 非对象时视为空对象；type 只放行 warning，其余一律收敛为 info，防止注入非法弹窗类型
    const data = payload && typeof payload === 'object' ? payload : {};
    const type = data.type === 'warning' ? 'warning' : 'info';
    // 标题、正文与详情仅接受字符串类型，固定只提供“确定”按钮
    const options = {
      type,
      title: typeof data.title === 'string' ? data.title : 'SimOS',
      message: typeof data.message === 'string' ? data.message : '',
      detail: typeof data.detail === 'string' ? data.detail : undefined,
      buttons: ['确定'],
    };
    // 同样优先依附于消息发送者所在窗口显示模态消息框，并把用户点击的按钮索引返回给渲染进程
    const senderWin = BrowserWindow.fromWebContents(event.sender) || getTargetWindow();
    const result = senderWin
      ? await dialog.showMessageBox(senderWin, options)
      : await dialog.showMessageBox(options);
    return { response: result.response };
  });
}

// 应用 ready 生命周期：注册 IPC 处理器、设置中文应用菜单并创建主窗口
app.whenReady().then(() => {
  registerIpcHandlers();
  Menu.setApplicationMenu(buildApplicationMenu());
  createWindow();
  // macOS 惯例：所有窗口已关闭时点击 Dock 图标（activate 事件）若无窗口则重新创建主窗口
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}).catch((error) => {
  // 启动阶段若发生严重异常则记录错误日志并主动退出进程，避免停留在半初始化状态
  console.error('[SimOS] 主进程启动失败:', error);
  app.quit();
});

// 所有窗口关闭事件：非 macOS 平台（Windows/Linux）直接退出应用，macOS(darwin) 按平台习惯驻留后台
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
