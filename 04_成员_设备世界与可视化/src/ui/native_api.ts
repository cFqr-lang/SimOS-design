import type { Kernel } from '../../../01_组长_架构与内核/src/core/kernel';
import type { BlockReason, LifeClass, ProcessRole } from '../../../01_组长_架构与内核/src/core/types';

// 原生另存为对话框的文件类型过滤器结构，与 Electron 端 dialog 选项对应。
export interface SaveFileFilter {
  name: string;
  extensions: string[];
}

// 跨 IPC 传递的文本导出请求：默认文件名、正文以及可选过滤器。
export interface SaveTextPayload {
  defaultName: string;
  content: string;
  filters?: SaveFileFilter[];
  filterName?: string;
  extensions?: string[];
}

export interface SaveTextResult {
  canceled?: boolean;
  filePath?: string;
  ok?: boolean;
}

export interface NativeMessagePayload {
  title: string;
  message: string;
  detail?: string;
  type?: 'info' | 'warning';
}

// preload 通过 contextBridge 暴露给页面的最小原生能力白名单接口。
export interface SimosNativeBridge {
  saveTextFile(payload: SaveTextPayload): Promise<SaveTextResult>;
  showMessage?(payload: NativeMessagePayload): Promise<{ response: number }>;
  getPlatformInfo?(): {
    platform: string;
    arch?: string;
    versions: { electron: string; chrome?: string; node?: string };
  };
  onMenuAction(callback: (action: string) => void): () => void;
}

// 挂载到 window.__simosApp 的自动化调试接口，供测试脚本读取内核与切换视图。
export interface SimosDebugApi {
  switchView(view: 1 | 2 | 3): void;
  getActiveView(): 1 | 2 | 3;
  getMainKernel(): Kernel;
  getLabKernel(): Kernel;
  getLeftKernel(): Kernel;
  getRightKernel(): Kernel;
  runSelfcheck(): Promise<string[]>;
}

// 扩展全局 Window 类型声明：原生桥与调试入口在纯浏览器预览下均可选缺省。
declare global {
  interface Window {
    simosNative?: SimosNativeBridge;
    __simosApp?: SimosDebugApi;
  }
}

// 按 id 获取必需 DOM 节点，缺失时立即抛错，避免后续渲染静默失败。
export function mustEl<T extends HTMLElement = HTMLElement>(id: string): T {
  // 从当前文档查找目标元素。
  const node = document.getElementById(id);
  // 模板未挂载或 id 拼写错误时给出明确异常。
  if (!node) throw new Error(`缺少必需 DOM 元素 #${id}`);
  return node as T;
}

// 创建带可选类名与文本内容的元素；文本走 textContent 以防 HTML 注入。
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  // 仅在传入非空类名时覆盖 className。
  if (className) node.className = className;
  // 区分“未传文本”与“显式传空字符串”。
  if (text !== undefined) node.textContent = text;
  return node;
}

// 仅在文本确实变化时写 DOM，减少高频刷新造成的重排与选择区抖动。
export function setText(node: HTMLElement, value: string): void {
  if (node.textContent !== value) node.textContent = value;
}

// 将进度或份额百分比限制在 0~100 区间后写入行内宽度，并跳过无变化写入。
export function setWidthPercent(node: HTMLElement, percent: number): void {
  const safe = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0;
  const next = `${safe.toFixed(4)}%`;
  if (node.style.width !== next) node.style.width = next;
}

// 获取 Canvas 2D 上下文，环境不支持时抛出带画布 id 的错误。
export function get2dContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error(`Canvas 2D 上下文不可用: #${canvas.id}`);
  return ctx;
}

// 内核占比统一以千分比存储，显示时除以 10 转为百分比。
export function permilleToPercent(permille: number, digits = 1): string {
  return `${(permille / 10).toFixed(digits)}%`;
}

// 同时展示百分比与原始千分比数值，方便和内核字段直接核对。
export function permilleDual(permille: number): string {
  return `${(permille / 10).toFixed(1)}% (${Math.round(permille)}‰)`;
}

// 阻塞原因枚举到中文说明的映射，排除无阻塞的空值分支。
export const BLOCK_REASON_TEXT: Record<Exclude<BlockReason, null>, string> = {
  DISK_IO: 'DISK_IO 磁盘I/O',
  NET_POLL: 'NET_POLL 网络等待',
  MUTEX_WAIT: 'MUTEX_WAIT 互斥锁等待',
  SEM_WAIT: 'SEM_WAIT 信号量等待',
  JOIN_WAIT: 'JOIN_WAIT 线程汇合',
  SLEEP: 'SLEEP 定时睡眠',
  QUEUE_WAIT: 'QUEUE_WAIT 队列等待',
  WORLD_CHANNEL: 'WORLD_CHANNEL 世界通道',
};

// 将可空阻塞原因转换为界面文本，空值统一显示“无阻塞”。
export function blockReasonText(reason: BlockReason): string {
  return reason ? BLOCK_REASON_TEXT[reason] : '无阻塞';
}

// 执行流状态中文标签表，供进程树与画布节点共用。
export const STATE_TEXT: Record<string, string> = {
  NEW: '新建',
  READY: '就绪',
  RUNNING: '运行',
  BLOCKED: '阻塞',
  TERMINATED: '已退出',
};

// 寿命档位中文标签表。
export const LIFE_CLASS_TEXT: Record<LifeClass, string> = {
  FAST: 'FAST 快寿命',
  NORMAL: 'NORMAL 普通寿命',
  SLOW: 'SLOW 慢寿命',
  UNKNOWN: 'UNKNOWN 未知',
};

// 在线行为画像标签到中文短名的映射。
export const BEHAVIOR_TAG_TEXT: Record<string, string> = {
  BT_KERNEL_DAEMON: '内核守护',
  BT_NET_SERVER: '网络服务',
  BT_SESSION_WORKER: '会话工作',
  BT_IO_HEAVY_TRANSIENT: '重I/O短事务',
  BT_BATCH_STREAM: '批处理流',
  BT_CPU_SUSTAINED: '持续计算',
  BT_UNKNOWN: '未知/待观察',
};

// 进程角色中文名称映射。
export const ROLE_TEXT: Record<ProcessRole, string> = {
  KERNEL_DAEMON: '内核守护',
  SYSTEM: '系统',
  DAEMON: '常驻服务',
  APP: '应用',
};

// 分配决策 reasonCode 图例说明，供右侧旁白面板的悬浮图例渲染。
export const REASON_EXPLAIN: Array<{ code: string; text: string }> = [
  { code: 'RC_STACK_INFRA', text: '基础设施栈通道：按 poolMode 原池借还内核栈/用户栈，不走业务寿命选区。' },
  { code: 'RC_KERNEL_CACHE', text: '内核缓冲路由：页缓存/套接字缓冲等内核块进入 fallbackZoneId 或策略回退区。' },
  { code: 'RC_LIFE_SITE_PAGE', text: '寿命选区 + 聚簇命中：找到同寿命档且同 allocSiteId 的未满页，优先聚拢同代码上下文。' },
  { code: 'RC_LIFE_ZONE_PARTIAL', text: '寿命选区 + 区内存量页：目标寿命区内有其它同寿命档未满页，直接使用其空槽。' },
  { code: 'RC_LIFE_ZONE_NEW', text: '寿命选区 + 领新片：目标区无合适未满页且 FreePool 有片，从公共池领新片建页。' },
  { code: 'RC_UNKNOWN_NORMAL', text: '未知/低置信兜底：寿命标签 UNKNOWN 或拿不准时保守进入中性区，避免污染快区。' },
  { code: 'RC_DEFRAG_RESCUE', text: '救急腾空成功：公共池无新片，通过半满页合并腾空/缓存回收腾出整片完成分配。' },
  { code: 'RC_STARVE_FAIL', text: '饥饿/OOM 失败：公共池耗尽且救急整理无效，本次分配失败并交固定重试规则处理。' },
];

// 将单个单元格编码为合法 CSV 字段：空值置空串，含逗号/引号/换行时加双引号并转义内部引号。
function csvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  // RFC 4180 规则：字段内双引号翻倍，整个字段外包一对双引号。
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// 逐行拼装 CSV：行内用英文逗号分隔、行间用 CRLF 分隔，末尾补换行兼容 Excel。
export function buildCsv(rows: Array<Array<string | number | boolean | null | undefined>>): string {
  return rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

// 导出结果的统一返回结构：标记是否取消、落盘路径以及是否经由原生通道。
export interface SaveOutcome {
  canceled: boolean;
  filePath?: string;
  viaNative: boolean;
}

// 保存文本文件：优先走 Electron 原生另存为 IPC；纯浏览器环境退化为隐藏链接触发下载。
export async function saveTextContent(payload: SaveTextPayload): Promise<SaveOutcome> {
  const nativeBridge = window.simosNative;
  if (nativeBridge) {
    // 原生路径由主进程弹对话框并写盘，只把可序列化结果带回渲染层。
    const result = await nativeBridge.saveTextFile(payload);
    return { canceled: Boolean(result.canceled), filePath: result.filePath, viaNative: true };
  }
  // 浏览器兜底路径：构造 UTF-8 Blob 并创建临时对象 URL。
  const blob = new Blob([payload.content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  // 从过滤器或扩展名候选中提取默认后缀，缺省为 txt。
  const ext = payload.filters?.[0]?.extensions?.[0] ?? payload.extensions?.[0] ?? 'txt';
  link.href = url;
  // 若默认名已含点号则直接沿用，否则补齐推断出的扩展名。
  link.download = payload.defaultName.includes('.') ? payload.defaultName : `${payload.defaultName}.${ext}`;
  link.style.display = 'none';
  // 部分浏览器要求节点在文档内才能触发合成点击，点击后立即摘除。
  document.body.appendChild(link);
  link.click();
  link.remove();
  // 延迟回收对象 URL，给浏览器异步开始下载留出时间。
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
  return { canceled: false, filePath: link.download, viaNative: false };
}

// 请求弹出原生消息框；非 Electron 环境或无桥接方法时返回 false 表示未弹窗。
export async function showNativeDialog(payload: NativeMessagePayload): Promise<boolean> {
  if (!window.simosNative?.showMessage) return false;
  await window.simosNative.showMessage(payload);
  return true;
}

// 记录当前全局提示条的自动隐藏定时器句柄，用于新消息到来时重置计时。
let toastTimer: number | undefined;

// 显示全局右下角提示条：同类样式通过 data-kind 切换，3.8 秒后自动隐藏。
export function showGlobalToast(message: string, kind: 'info' | 'success' | 'warning' = 'info'): void {
  const toast = document.getElementById('global-toast');
  if (!toast) return;
  // 连续触发提示时清除旧定时器，避免新提示被提前隐藏。
  if (toastTimer !== undefined) window.clearTimeout(toastTimer);
  toast.textContent = message;
  toast.dataset.kind = kind;
  toast.hidden = false;
  toastTimer = window.setTimeout(() => {
    toast.hidden = true;
  }, 3800);
}
