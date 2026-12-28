/**
 * SimOS preload 安全桥：只暴露可序列化参数与返回值，不暴露 ipcRenderer。
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// 通过 contextBridge 向隔离的页面主世界暴露白名单对象 window.simosNative（共 4 个方法），绝不暴露 ipcRenderer 本体
contextBridge.exposeInMainWorld('simosNative', {
  saveTextFile(payload) {
    // 通过 IPC 请求主进程弹出另存为对话框并写入文本：入参与返回值均为可结构化克隆的普通数据
    return ipcRenderer.invoke('simos:save-text-file', payload);
  },

  showMessage(payload) {
    // 请求主进程显示原生消息提示框，并返回包含按钮索引 response 的结果对象
    return ipcRenderer.invoke('simos:show-message', payload);
  },

  getPlatformInfo() {
    // 只读返回受限的平台与版本字段（平台、CPU 架构及 Electron/Chrome/Node 版本字符串），不暴露完整 process 对象
    return {
      platform: process.platform,
      arch: process.arch,
      versions: {
        electron: process.versions.electron || '',
        chrome: process.versions.chrome || '',
        node: process.versions.node || '',
      },
    };
  },

  onMenuAction(callback) {
    // 订阅主进程菜单动作通知：严格校验入参必须是函数，否则抛 TypeError
    if (typeof callback !== 'function') {
      throw new TypeError('菜单订阅回调必须是函数');
    }
    // 包装监听器：过滤掉原始 IPC event 对象（防止页面拿到 sender 等能力），只把 action 转成字符串传给业务回调
    const listener = (_event, action) => callback(String(action));
    // 用包装后的 listener 订阅 menu-action 通道，保证之后能通过同一函数引用精确移除监听
    ipcRenderer.on('menu-action', listener);
    // 返回取消订阅闭包：页面卸载或视图销毁时调用它即可解除本次监听，防止回调泄漏
    return () => ipcRenderer.removeListener('menu-action', listener);
  },
});
