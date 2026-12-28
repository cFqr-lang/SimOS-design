import { get2dContext } from './native_api';

// 单条时间序列的描述：图例名、颜色、所属纵轴、线型以及取值函数。
export interface SeriesSpec<T> {
  label: string;
  color: string;
  axis: 'left' | 'right';
  dashed?: boolean;
  dashPattern?: number[];
  value: (sample: T) => number;
}

// 时间轴图表配置：横轴上限、左右纵轴标题与可选固定上下界。
export interface TimeChartOptions {
  xMax: number;
  leftUnit: string;
  rightUnit?: string;
  leftMin?: number;
  leftMax?: number;
  rightMin?: number;
  rightMax?: number;
}

// 将纵轴最大原始值向上取整到 1/2/2.5/5×10^n 的“整齐刻度”，便于读图。
function niceCeil(rawMax: number): number {
  // 非正数或无效输入给一个安全的小量程兜底。
  if (!Number.isFinite(rawMax) || rawMax <= 0) return 10;
  // 提取数量级 mag 与归一化尾数 norm。
  const mag = 10 ** Math.floor(Math.log10(rawMax));
  const norm = rawMax / mag;
  let nice = 10;
  if (norm <= 1) nice = 1;
  else if (norm <= 2) nice = 2;
  else if (norm <= 2.5) nice = 2.5;
  else if (norm <= 5) nice = 5;
  return nice * mag;
}

// 坐标刻度文本压缩格式：百万级用 M、万级用 k，小数保留一位。
function formatTick(value: number): string {
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (Math.abs(value) >= 10_000) return `${(value / 1000).toFixed(1)}k`;
  if (Math.abs(value) >= 100 || Number.isInteger(value)) return String(Math.round(value));
  return value.toFixed(1);
}

// 在指定画布上绘制多序列时间折线图，支持左右双纵轴、虚线与最新点高亮。
export function drawTimeChart<T>(
  canvas: HTMLCanvasElement,
  samples: readonly T[],
  xOf: (sample: T) => number,
  series: readonly SeriesSpec<T>[],
  options: TimeChartOptions,
): void {
  // 高分屏按设备像素比放大底层缓冲，上限 2 倍兼顾清晰度与性能。
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const rect = canvas.getBoundingClientRect();
  const cssW = Math.max(220, Math.floor(rect.width || canvas.clientWidth || 520));
  const cssH = Math.max(150, Math.floor(rect.height || canvas.clientHeight || 220));
  // 仅在画布物理尺寸变化时重设宽高，避免每帧清空状态与闪烁。
  const targetW = Math.round(cssW * dpr);
  const targetH = Math.round(cssH * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  // 重置变换矩阵为纯缩放，后续全部使用 CSS 像素坐标绘制。
  const ctx = get2dContext(canvas);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#0B1020';
  ctx.fillRect(0, 0, cssW, cssH);

  // 判断是否需要右侧纵轴：显式给出右轴单位或存在右轴序列时启用。
  const hasRight = Boolean(options.rightUnit) || series.some((s) => s.axis === 'right');
  // 绘图区四周留白：左侧给刻度数字，右侧按是否有右轴分配空间。
  const padL = 50;
  const padR = hasRight ? 52 : 18;
  const padT = 16;
  const padB = 28;
  const plotW = Math.max(40, cssW - padL - padR);
  const plotH = Math.max(40, cssH - padT - padB);
  // 横轴最大值至少为 1，防止后续归一化除以零。
  const xMax = Math.max(1, options.xMax);

  // 扫描全部序列样本，分别为左右纵轴找出未固定上限时的最大观测值。
  let leftRawMax = options.leftMax ?? 0;
  let rightRawMax = options.rightMax ?? 0;
  for (const s of series) {
    const target = s.axis === 'right' ? 'right' : 'left';
    for (const item of samples) {
      const v = s.value(item);
      if (target === 'right' && options.rightMax === undefined) rightRawMax = Math.max(rightRawMax, v);
      if (target === 'left' && options.leftMax === undefined) leftRawMax = Math.max(leftRawMax, v);
    }
  }
  // 确定左右纵轴最终上下界：未固定上限时上浮 8% 余量再取整齐刻度。
  const leftMin = options.leftMin ?? 0;
  const rightMin = options.rightMin ?? 0;
  const leftMax = options.leftMax ?? niceCeil(leftRawMax * 1.08);
  const rightMax = options.rightMax ?? niceCeil(rightRawMax * 1.08);
  // 值域跨度保底为 1，避免平坦序列触发零除。
  const safeLeftSpan = Math.max(1, leftMax - leftMin);
  const safeRightSpan = Math.max(1, rightMax - rightMin);

  // 绘制 5 条水平网格线（含底轴）以及左右两侧对应的纵轴刻度文本。
  ctx.font = '10px "Microsoft YaHei", sans-serif';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i += 1) {
    const p = i / 4;
    // Canvas y 轴向下增长，因此用 1-p 让 p=0 落在底部。
    const y = padT + plotH * (1 - p);
    ctx.strokeStyle = i === 0 ? '#334155' : '#1E293B';
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();
    // 左轴刻度右对齐放在绘图区左侧。
    ctx.fillStyle = '#94A3B8';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(formatTick(leftMin + safeLeftSpan * p), padL - 6, y);
    // 右轴刻度左对齐放在绘图区右侧。
    if (hasRight) {
      ctx.fillStyle = '#94A3B8';
      ctx.textAlign = 'left';
      ctx.fillText(formatTick(rightMin + safeRightSpan * p), padL + plotW + 6, y);
    }
  }

  // 绘制底部 5 个横轴 tick 标签，首尾对齐方式微调以免越界。
  ctx.fillStyle = '#64748B';
  ctx.textBaseline = 'top';
  for (let i = 0; i <= 4; i += 1) {
    const p = i / 4;
    const x = padL + plotW * p;
    ctx.textAlign = i === 0 ? 'left' : i === 4 ? 'right' : 'center';
    ctx.fillText(String(Math.round(xMax * p)), x, padT + plotH + 7);
  }
  // 在图表左上角与右上角标注左右轴单位说明。
  ctx.textAlign = 'left';
  ctx.fillStyle = '#94A3B8';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(`左轴: ${options.leftUnit}`, padL, 11);
  if (hasRight && options.rightUnit) {
    ctx.textAlign = 'right';
    ctx.fillText(`右轴: ${options.rightUnit}`, padL + plotW, 11);
  }

  // 逐条绘制序列折线，保存/恢复画布状态以隔离虚线样式与颜色。
  for (const s of series) {
    ctx.save();
    ctx.strokeStyle = s.color;
    ctx.fillStyle = s.color;
    ctx.lineWidth = 1.8;
    ctx.setLineDash(s.dashed ? (s.dashPattern ?? [6, 4]) : []);
    ctx.beginPath();
    // 把每个采样点的 (tick, value) 归一化映射到绘图区像素坐标。
    for (let i = 0; i < samples.length; i += 1) {
      const item = samples[i];
      if (!item) continue;
      const xVal = xOf(item);
      const yVal = s.value(item);
      // 横纵坐标比例都夹在 [0,1]，防止越界样本画出图表外框。
      const px = padL + Math.max(0, Math.min(1, xVal / xMax)) * plotW;
      const span = s.axis === 'right' ? safeRightSpan : safeLeftSpan;
      const base = s.axis === 'right' ? rightMin : leftMin;
      const py = padT + plotH - Math.max(0, Math.min(1, (yVal - base) / span)) * plotH;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
    // 先还原实线设置，避免影响后续端点圆点或其它序列。
    ctx.setLineDash([]);
    // 在最新采样点处画一个小圆点，强调当前实时值位置。
    const last = samples.at(-1);
    if (last) {
      const xVal = xOf(last);
      const yVal = s.value(last);
      const px = padL + Math.max(0, Math.min(1, xVal / xMax)) * plotW;
      const span = s.axis === 'right' ? safeRightSpan : safeLeftSpan;
      const base = s.axis === 'right' ? rightMin : leftMin;
      const py = padT + plotH - Math.max(0, Math.min(1, (yVal - base) / span)) * plotH;
      ctx.beginPath();
      ctx.arc(px, py, 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
}
