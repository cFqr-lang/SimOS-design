/**
 * SimOS preload 安全桥。
 *
 * 渲染进程不能直接访问 Electron 或 Node API。这里只暴露两个能力：
 * 1. 保存文本文件。
 * 2. 订阅主进程转发的原生菜单动作。
 *
 * 所有接口都返回普通可序列化值，避免把 ipcRenderer 对象泄漏到页面。
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('simosNative', {
  saveTextFile(payload) {
    return ipcRenderer.invoke('simos:save-text-file', payload);
  },

  onMenuAction(callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('菜单订阅回调必须是函数');
    }

    const listener = (_event, action) => callback(action);
    ipcRenderer.on('menu-action', listener);
    return () => ipcRenderer.removeListener('menu-action', listener);
  },
});
