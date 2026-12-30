import type { ZoneConfig, ZoneSummary } from '../../../01_组长_架构与内核/src/core/types';
import { el, get2dContext, setText } from './native_api';

// 公共空闲片池 FreePool 固定浅灰，避免被误认为某个寿命区，并与浅色画布形成清晰区分。
export const FREEPOOL_COLOR = '#DCE4EE';
// 全局混放占用（owner=-2）固定中灰蓝色，与寿命分区调色板严格区分。
export const GLOBAL_OWNER_COLOR = '#64748B';

// 矩阵绘制所需的最小内存渲染快照结构，完整快照与精简视图均可满足。
export interface RenderLike {
  layoutMode: 'ZONES' | 'GLOBAL_POOL' | 'G3_QUOTA';
  zoneIndex: Uint8Array;
  fillPermille: Uint16Array;
  flagBits: Uint8Array;
  owner?: Int16Array | readonly number[];
  freePoolFrames: number;
}

// 单次分配、释放或收缩的格子高亮动效描述。
export interface CellEffect {
  kind: 'alloc' | 'free' | 'shrink';
  pfns: number[];
  startTs: number;
  durationMs: number;
}

// 半满页合并腾空时的迁移流线：记录源 PFN、目标 PFN 与动画时间窗。
export interface CompactFlow {
  fromPfn: number;
  toPfn: number;
  startTs: number;
  durationMs: number;
}

// 矩阵网格几何参数：行列数、缩放后格宽、左上角原点与画布 CSS 边长。
export interface MatrixGeometry {
  cols: number;
  rows: number;
  cell: number;
  left: number;
  top: number;
  sizeCss: number;
}

// 计算方阵网格的几何布局：按接近正方形的行列排布 PFN，再叠加缩放与平移偏移。
export function getMatrixGeometry(
  totalFrames: number,
  sizeCss: number,
  scale: number,
  panX: number,
  panY: number,
): MatrixGeometry {
  // 总片数与缩放倍数都做安全夹取：缩放限制在 1~8 倍之间。
  const safeTotal = Math.max(1, totalFrames);
  // 列数取平方根向上取整，行数按剩余片数补齐（如 4096 -> 64×64）。
  const cols = Math.ceil(Math.sqrt(safeTotal));
  const rows = Math.ceil(safeTotal / cols);
  const safeScale = Math.max(1, Math.min(8, scale));
  // 1 倍缩放下预留四周各 4px 边距，算出基础格宽后再乘缩放倍数。
  const baseCell = Math.max(1, (sizeCss - 8) / cols);
  const cell = baseCell * safeScale;
  return {
    cols,
    rows,
    cell,
    // 网格先居中放置，再加上用户拖拽产生的像素级平移量 panX / panY。
    left: (sizeCss - cols * cell) / 2 + panX,
    top: (sizeCss - rows * cell) / 2 + panY,
    sizeCss,
  };
}

// 由画布局部像素坐标反查物理页片号 PFN；落在网格外或末尾空位时返回 -1。
export function pfnAtCanvasPoint(
  totalFrames: number,
  sizeCss: number,
  scale: number,
  panX: number,
  panY: number,
  x: number,
  y: number,
): number {
  // 使用与绘制完全一致的缩放和平移参数，保证点击命中不错位。
  const g = getMatrixGeometry(totalFrames, sizeCss, scale, panX, panY);
  // 逆向变换：减去网格原点并除以格宽，向下取整得到行列下标。
  const col = Math.floor((x - g.left) / g.cell);
  const row = Math.floor((y - g.top) / g.cell);
  if (col < 0 || row < 0 || col >= g.cols || row >= g.rows) return -1;
  // 行优先展开为一维物理页片号，并校验不超过实际总片数。
  const pfn = row * g.cols + col;
  return pfn >= 0 && pfn < totalFrames ? pfn : -1;
}

// 准备正方形高分屏画布：同步底层像素缓冲并设置 DPR 缩放变换。
// 注意：传入 cssSizeHint 时 CSS 尺寸由外部（resizeMatrixCanvas）统一管理，此处绝不回写 style.width/height，
// 避免在非整数系统缩放（如 125%/150%/165%）下与 ResizeObserver 形成两个写者互相覆盖导致矩阵持续缩小。
export function prepareSquareCanvas(
  canvas: HTMLCanvasElement,
  cssSizeHint?: number,
): { ctx: CanvasRenderingContext2D; sizeCss: number } {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const rect = canvas.getBoundingClientRect();
  // 优先采用外部传入的边长提示，其次取实际布局宽度，最小不小于 80px。
  const sizeCss = Math.max(80, Math.floor(cssSizeHint ?? (rect.width || canvas.clientWidth || 480)));
  const backing = Math.round(sizeCss * dpr);
  // 仅尺寸变化时重设底层像素缓冲，避免无意义的画布清空。
  if (canvas.width !== backing || canvas.height !== backing) {
    canvas.width = backing;
    canvas.height = backing;
  }
  // 仅在未传 cssSizeHint（独立兜底调用）时才回写 CSS 尺寸。
  if (cssSizeHint === undefined) {
    const cssSize = `${sizeCss}px`;
    if (canvas.style.width !== cssSize) canvas.style.width = cssSize;
    if (canvas.style.height !== cssSize) canvas.style.height = cssSize;
  }
  const ctx = get2dContext(canvas);
  // 设定纯 DPR 缩放矩阵，后续坐标全部按 CSS 像素解释。
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, sizeCss };
}

// 把 #RGB 或 #RRGGBB 十六进制颜色解析为 0~255 的 RGB 三元组，异常时回退主题蓝。
function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  // 三位缩写逐位翻倍，其余补齐到 6 位。
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean.padEnd(6, '0').slice(0, 6);
  const n = Number.parseInt(full, 16);
  if (!Number.isFinite(n)) return [56, 189, 248];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// 按 factor（0~1）把源颜色线性混合到目标颜色，常用于亮度渐变与压暗处理。
function mixHex(hex: string, target: string, factor: number): string {
  const a = hexToRgb(hex);
  const b = hexToRgb(target);
  const r = Math.round(a[0] + (b[0] - a[0]) * factor);
  const g = Math.round(a[1] + (b[1] - a[1]) * factor);
  const bl = Math.round(a[2] + (b[2] - a[2]) * factor);
  return `rgb(${r}, ${g}, ${bl})`;
}

// 为十六进制颜色附加指定透明度，生成 rgba() 字符串。
function hexAlpha(hex: string, alpha: number): string {
  const c = hexToRgb(hex);
  return `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${alpha})`;
}

// 预生成某寿命区颜色的 21 级亮度色阶：槽占用率越高颜色越亮越饱和。
function buildShades(hex: string): string[] {
  const list: string[] = [];
  for (let i = 0; i <= 20; i += 1) {
    const fill = i / 20;
    // 亮度混合：低占用偏向浅底色，满占用趋向所属区纯饱和色，适配亮色调画布。
    const saturation = 0.42 + 0.58 * fill;
    list.push(mixHex(hex, '#F1F5F9', 1 - saturation));
  }
  return list;
}

// 在矩阵格子上叠加短时动效：分配蓝框扩散、释放波纹、收缩冲击环以及整理搬移流线。
function drawOverlayEffects(
  ctx: CanvasRenderingContext2D,
  g: MatrixGeometry,
  ts: number,
  effects: readonly CellEffect[],
  flows: readonly CompactFlow[],
): void {
  for (const effect of effects) {
    // 计算动画归一化进度 p（0~1），不在生命周期内的直接跳过；alpha 随时间衰减。
    const p = (ts - effect.startTs) / effect.durationMs;
    if (p < 0 || p >= 1) continue;
    const alpha = 1 - p;
    ctx.save();
    if (effect.kind === 'alloc') {
      // 分配动效：青色半透明方块从格内向外扩展并渐隐。
      ctx.strokeStyle = `rgba(56, 189, 248, ${(alpha * 0.95).toFixed(3)})`;
      ctx.fillStyle = `rgba(56, 189, 248, ${(alpha * 0.28).toFixed(3)})`;
      ctx.lineWidth = Math.max(1.2, Math.min(3, g.cell * 0.16));
      for (const pfn of effect.pfns) {
        if (pfn < 0 || pfn >= g.cols * g.rows) continue;
        // 由一维 PFN 还原二维行列及画布坐标。
        const col = pfn % g.cols;
        const row = Math.floor(pfn / g.cols);
        const x = g.left + col * g.cell;
        const y = g.top + row * g.cell;
        // 视口外的格子跳过绘制，降低大规模分配时的开销。
        if (x < -g.cell || y < -g.cell || x > g.sizeCss + g.cell || y > g.sizeCss + g.cell) continue;
        const pad = -g.cell * 0.25 * p;
        ctx.fillRect(x - pad, y - pad, g.cell + pad * 2, g.cell + pad * 2);
        ctx.strokeRect(x - pad, y - pad, g.cell + pad * 2, g.cell + pad * 2);
      }
    } else if (effect.kind === 'free') {
      // 释放动效：灰色细圆环从格中心向外扩散。
      ctx.strokeStyle = `rgba(148, 163, 184, ${(alpha * 0.85).toFixed(3)})`;
      ctx.lineWidth = 1.5;
      for (const pfn of effect.pfns) {
        const col = pfn % g.cols;
        const row = Math.floor(pfn / g.cols);
        const cx = g.left + (col + 0.5) * g.cell;
        const cy = g.top + (row + 0.5) * g.cell;
        ctx.beginPath();
        ctx.arc(cx, cy, g.cell * (0.4 + p * 1.4), 0, Math.PI * 2);
        ctx.stroke();
      }
    } else {
      // 收缩腾空动效：更大范围的蓝色冲击环标示整片归还公共池的位置。
      ctx.strokeStyle = `rgba(56, 189, 248, ${(alpha * 0.9).toFixed(3)})`;
      ctx.lineWidth = Math.max(1.2, g.cell * 0.14);
      for (const pfn of effect.pfns) {
        const col = pfn % g.cols;
        const row = Math.floor(pfn / g.cols);
        const cx = g.left + (col + 0.5) * g.cell;
        const cy = g.top + (row + 0.5) * g.cell;
        if (cx < -g.cell * 6 || cy < -g.cell * 6 || cx > g.sizeCss + g.cell * 6 || cy > g.sizeCss + g.cell * 6) continue;
        ctx.beginPath();
        ctx.arc(cx, cy, g.cell * (0.45 + p * 4.2), 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // 绘制内存整理搬移流线：源页到目标页的虚线轨迹加上沿轨迹推进的光点。
  for (const flow of flows) {
    const p = (ts - flow.startTs) / flow.durationMs;
    if (p < 0 || p >= 1) continue;
    // 起止 PFN 各自换算到所属格子的中心坐标。
    const sx = g.left + ((flow.fromPfn % g.cols) + 0.5) * g.cell;
    const sy = g.top + (Math.floor(flow.fromPfn / g.cols) + 0.5) * g.cell;
    const tx = g.left + ((flow.toPfn % g.cols) + 0.5) * g.cell;
    const ty = g.top + (Math.floor(flow.toPfn / g.cols) + 0.5) * g.cell;
    ctx.save();
    // 底层画渐隐虚线表示迁移方向与路径。
    ctx.strokeStyle = `rgba(56, 189, 248, ${((1 - p) * 0.32).toFixed(3)})`;
    ctx.lineWidth = 1.2;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(tx, ty);
    ctx.stroke();
    ctx.setLineDash([]);
    // 光点头部进度略快于整体时间进度（1.5 倍速），提前抵达目标格。
    const headP = Math.min(1, p * 1.5);
    const hx = sx + (tx - sx) * headP;
    const hy = sy + (ty - sy) * headP;
    ctx.fillStyle = `rgba(125, 211, 252, ${(1 - p).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(hx, hy, Math.max(2.5, g.cell * 0.42), 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
}

// 矩阵着色口径：zone=严格按所属寿命区染色；usage=区分业务寿命页与固定回退的基础设施页。
export type MatrixColorMode = 'zone' | 'usage';

// 页用途分类编码（纯 UI 展示层使用，由视图一根据公开只读接口派生，不属于内核契约）。
export const PAGE_CAT = {
  FREE: 0,
  BIZ: 1,
  CACHE: 2,
  KERNEL_BUF: 3,
  STACK: 4,
} as const;

// 基础设施页专用低饱和冷灰/蓝灰色阶（与快橙/普通绿/慢蓝业务色彻底错开，并按浅→深区分用途）。
export const INFRA_PAGE_COLORS = {
  cache: '#D5E5E8',
  kernelBuf: '#C3CBD8',
  stack: '#8E9BAE',
} as const;

// 派生页用途分类所需的最小只读接口（视图一主矩阵与视图三左右小矩阵共用同一逻辑，避免口径漂移）。
interface PageCategorySource {
  getAliveBlocks(): ReadonlyArray<{
    freed: boolean; isSlabSlot: boolean; channel: string; allocSiteId: string; pfns: readonly number[];
  }>;
  getSlabPage(pfn: number): { pageKind: string } | undefined;
}

// 基于公开只读接口派生每片物理页的用途分类（纯 UI 展示层计算，不触碰内核任何可变状态）。
export function computePageCategory(totalFrames: number, mm: PageCategorySource): Uint8Array {
  const arr = new Uint8Array(totalFrames);
  arr.fill(PAGE_CAT.BIZ);
  for (const b of mm.getAliveBlocks()) {
    if (b.freed || b.isSlabSlot) continue;
    let cat: number = PAGE_CAT.BIZ;
    if (b.channel === 'USER_STACK' || b.channel === 'KERNEL_STACK') cat = PAGE_CAT.STACK;
    else if (b.channel === 'KERNEL_BUFFER') {
      cat = b.allocSiteId === 'kernel_page_cache@inode_page' ? PAGE_CAT.CACHE : PAGE_CAT.KERNEL_BUF;
    }
    for (const pfn of b.pfns) {
      if (pfn >= 0 && pfn < totalFrames) arr[pfn] = cat;
    }
  }
  // 内核 Slab 页（pageKind='KERNEL'）属于内核缓冲而非用户业务寿命页，归入中性内核缓冲色。
  for (let pfn = 0; pfn < totalFrames; pfn += 1) {
    const page = mm.getSlabPage(pfn);
    if (page && page.pageKind === 'KERNEL') arr[pfn] = PAGE_CAT.KERNEL_BUF;
  }
  return arr;
}

// 矩阵一次绘制的全部输入参数：内存快照、分区配置、视口变换与交互高亮。
export interface DrawMatrixOptions {
  snap: RenderLike;
  zones: readonly ZoneConfig[];
  totalFrames: number;
  scale: number;
  panX: number;
  panY: number;
  ts: number;
  effects?: readonly CellEffect[];
  flows?: readonly CompactFlow[];
  highlightPfn?: number;
  showFlags?: boolean;
  // 显式指定目标画布 CSS 边长；容器处于 hidden 态时用此提示避免回退到默认 480px 导致迷你矩阵被居中裁剪。
  cssSizeHint?: number;
  // 可选着色口径与页用途分类数组；缺省 colorMode='zone' 时完全保持原有染色行为。
  colorMode?: MatrixColorMode;
  pageCategory?: Uint8Array;
}

// 绘制物理页片染色矩阵主入口：铺底色、按优先级填色、叠加标志纹理、动效与悬停框。
export function drawMatrix(canvas: HTMLCanvasElement, options: DrawMatrixOptions): MatrixGeometry {
  const { ctx, sizeCss } = prepareSquareCanvas(canvas, options.cssSizeHint);
  const g = getMatrixGeometry(options.totalFrames, sizeCss, options.scale, options.panX, options.panY);
  const { snap, zones } = options;
  // showFlags 默认开启，显式传 false 才关闭斜线与角标。
  const showFlags = options.showFlags !== false;

  // 用明亮浅灰白背景清空整块画布。
  ctx.fillStyle = '#F8FAFC';
  ctx.fillRect(0, 0, sizeCss, sizeCss);

  // 为每个寿命区预计算 21 级占用亮度色板，以及 G3 私有空闲的半透明基色。
  const palettes = zones.map((z) => buildShades(z.colorHex));
  const privateFreeBase = zones.map((z) => hexAlpha(z.colorHex, 0.22));

  // 视口裁剪：只遍历当前画布可见的行列区间，缩放平移后仍避免全量无效遍历。
  const colStart = Math.max(0, Math.floor((-g.left) / g.cell));
  const rowStart = Math.max(0, Math.floor((-g.top) / g.cell));
  const colEnd = Math.min(g.cols - 1, Math.ceil((sizeCss - g.left) / g.cell));
  const rowEnd = Math.min(g.rows - 1, Math.ceil((sizeCss - g.top) / g.cell));
  // 格宽足够大时留出细缝隙增强颗粒感，缩小时取消缝隙。
  const gap = g.cell >= 6 ? Math.min(1.1, Math.max(0.5, g.cell * 0.075)) : 0;
  const drawSize = Math.max(0.8, g.cell - gap);

  for (let row = rowStart; row <= rowEnd; row += 1) {
    const base = row * g.cols;
    const y = g.top + row * g.cell;
    for (let col = colStart; col <= colEnd; col += 1) {
      const pfn = base + col;
      if (pfn >= options.totalFrames) continue;
      const x = g.left + col * g.cell;
      // 读取该 PFN 的位标志、分区号、属主与槽占用千分比。
      const flags = snap.flagBits[pfn] ?? 0;
      const zi = snap.zoneIndex[pfn] ?? 255;
      const owner = snap.owner ? (snap.owner[pfn] ?? -1) : -1;
      const fill = snap.fillPermille[pfn] ?? 0;
      // 把 0~1000 的占用率映射到 0~20 号色阶桶。
      const bucket = Math.max(0, Math.min(20, Math.floor((fill * 20) / 1000)));
      // 填色优先级：G3 私有空闲 > G3 栈借基础设施 > FreePool > 全局混放 > 寿命区亮度色板。
      let color = FREEPOOL_COLOR;
      if (flags & 8) {
        // bit3（值 8）：私有空闲配额片，染所属区低透明度同色。
        color = privateFreeBase[zi] ?? hexAlpha(zones[0]?.colorHex ?? '#38BDF8', 0.22);
      } else if (flags & 16) {
        // bit4（值 16）：基础设施栈借用页，染深 slate 混合所属区颜色以区分普通业务页。
        color = mixHex(zones[zi]?.colorHex ?? '#64748B', '#334155', 0.48);
      } else if (zi === 255 || (owner === -1 && zi !== 254 && zi < 254)) {
        // zoneIndex=255 或无属主普通空闲片：统一 FreePool 浅灰。
        color = FREEPOOL_COLOR;
      } else if (zi === 254 || owner === -2) {
        // zoneIndex=254 或 owner=-2：全局混放策略占用统一灰蓝，绝不伪装寿命区颜色。
        color = GLOBAL_OWNER_COLOR;
      } else if (zi >= 0 && zi < palettes.length) {
        // 寿命区占用：默认按所属区色板与占用率桶选色；usage 口径下把固定落回退区的基础设施页单独染中性色。
        if (options.colorMode === 'usage' && options.pageCategory && pfn < options.pageCategory.length) {
          const cat = options.pageCategory[pfn];
          if (cat === PAGE_CAT.CACHE) color = INFRA_PAGE_COLORS.cache;
          else if (cat === PAGE_CAT.KERNEL_BUF) color = INFRA_PAGE_COLORS.kernelBuf;
          else if (cat === PAGE_CAT.STACK) color = INFRA_PAGE_COLORS.stack;
          else color = palettes[zi]?.[bucket] ?? zones[zi]?.colorHex ?? '#38BDF8';
        } else {
          color = palettes[zi]?.[bucket] ?? zones[zi]?.colorHex ?? '#38BDF8';
        }
      }
      ctx.fillStyle = color;
      ctx.fillRect(x, y, drawSize, drawSize);
    }
  }

  // 标志位纹理叠加：格子太小（小于 3px）时关闭以免糊成一片。
  if (showFlags && g.cell >= 3) {
    // 第一遍合并路径：非私有空闲的栈相关页（bit0，值 1）画深色反斜线，批量一次 stroke。
    ctx.lineWidth = Math.max(0.65, Math.min(1.6, g.cell * 0.1));
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.45)';
    ctx.beginPath();
    let hasStack = false;
    for (let row = rowStart; row <= rowEnd; row += 1) {
      for (let col = colStart; col <= colEnd; col += 1) {
        const pfn = row * g.cols + col;
        if (pfn >= options.totalFrames) continue;
        const flags = snap.flagBits[pfn] ?? 0;
        if (!(flags & 1) || (flags & 8)) continue;
        const x = g.left + col * g.cell;
        const y = g.top + row * g.cell;
        ctx.moveTo(x + 0.8, y + drawSize - 0.8);
        ctx.lineTo(x + drawSize - 0.8, y + 0.8);
        hasStack = true;
      }
    }
    if (hasStack) ctx.stroke();

    // 按寿命区分别叠加 G3 私有空闲细斜纹与基础设施栈借用深色斜纹。
    for (let zi = 0; zi < zones.length; zi += 1) {
      const z = zones[zi];
      if (!z) continue;
      // 私有空闲配额：用所属区主题色画正斜线。
      ctx.strokeStyle = hexAlpha(z.colorHex, 0.72);
      ctx.lineWidth = Math.max(0.7, g.cell * 0.12);
      ctx.beginPath();
      let hasPrivate = false;
      for (let row = rowStart; row <= rowEnd; row += 1) {
        for (let col = colStart; col <= colEnd; col += 1) {
          const pfn = row * g.cols + col;
          if (pfn >= options.totalFrames) continue;
          const flags = snap.flagBits[pfn] ?? 0;
          if (!(flags & 8) || (snap.zoneIndex[pfn] ?? -1) !== zi) continue;
          const x = g.left + col * g.cell;
          const y = g.top + row * g.cell;
          ctx.moveTo(x, y + drawSize);
          ctx.lineTo(x + drawSize, y);
          hasPrivate = true;
        }
      }
      if (hasPrivate) ctx.stroke();

      // 基础设施借用栈页：用深色粗线覆盖正斜线，形成深色纹理对比。
      ctx.strokeStyle = 'rgba(15, 23, 42, 0.92)';
      ctx.lineWidth = Math.max(0.9, g.cell * 0.18);
      ctx.beginPath();
      let hasInfra = false;
      for (let row = rowStart; row <= rowEnd; row += 1) {
        for (let col = colStart; col <= colEnd; col += 1) {
          const pfn = row * g.cols + col;
          if (pfn >= options.totalFrames) continue;
          const flags = snap.flagBits[pfn] ?? 0;
          if (!(flags & 16) || (snap.zoneIndex[pfn] ?? -1) !== zi) continue;
          const x = g.left + col * g.cell;
          const y = g.top + row * g.cell;
          ctx.moveTo(x, y + drawSize);
          ctx.lineTo(x + drawSize, y);
          hasInfra = true;
        }
      }
      if (hasInfra) ctx.stroke();
    }

    // 共享页标记（bit2，值 4）：在格内画深墨色内描边方框。
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.72)';
    ctx.lineWidth = Math.max(0.6, g.cell * 0.08);
    ctx.beginPath();
    let hasShared = false;
    for (let row = rowStart; row <= rowEnd; row += 1) {
      for (let col = colStart; col <= colEnd; col += 1) {
        const pfn = row * g.cols + col;
        if (pfn >= options.totalFrames) continue;
        if (!((snap.flagBits[pfn] ?? 0) & 4)) continue;
        ctx.rect(g.left + col * g.cell + 0.4, g.top + row * g.cell + 0.4, Math.max(0.5, drawSize - 0.8), Math.max(0.5, drawSize - 0.8));
        hasShared = true;
      }
    }
    if (hasShared) ctx.stroke();

    // DMA 钉住标记（bit1，值 2）：在格子右上角画小红点。
    ctx.fillStyle = '#EF4444';
    const dot = Math.max(2, g.cell * 0.28);
    for (let row = rowStart; row <= rowEnd; row += 1) {
      for (let col = colStart; col <= colEnd; col += 1) {
        const pfn = row * g.cols + col;
        if (pfn >= options.totalFrames) continue;
        if (!((snap.flagBits[pfn] ?? 0) & 2)) continue;
        ctx.fillRect(g.left + col * g.cell + drawSize - dot, g.top + row * g.cell, dot, dot);
      }
    }
  }

  // 存在分配/释放/收缩动效或整理流线时，在静态格子上层叠绘制动效层。
  if (options.effects?.length || options.flows?.length) {
    drawOverlayEffects(ctx, g, options.ts, options.effects ?? [], options.flows ?? []);
  }

  // 悬停高亮框：鼠标命中的 PFN 外扩 1px 画深色醒目边框。
  if (options.highlightPfn !== undefined && options.highlightPfn >= 0 && options.highlightPfn < options.totalFrames) {
    const col = options.highlightPfn % g.cols;
    const row = Math.floor(options.highlightPfn / g.cols);
    ctx.strokeStyle = '#0F172A';
    ctx.lineWidth = 2;
    ctx.strokeRect(g.left + col * g.cell - 1, g.top + row * g.cell - 1, drawSize + 2, drawSize + 2);
  }

  // 最后画整个矩阵网格的外围边框，并返回几何信息供外部复用。
  ctx.strokeStyle = '#CBD5E1';
  ctx.lineWidth = 1;
  ctx.strokeRect(g.left - 1, g.top - 1, g.cols * g.cell + 2, g.rows * g.cell + 2);
  return g;
}

// 份额条中单个分段的内部描述：唯一键、类别、分区下标、片数与中英文标签。
interface SegmentSpec {
  key: string;
  kind: 'zone' | 'privateFree' | 'infra' | 'free' | 'global';
  zoneIdx: number;
  count: number;
  label: string;
  shortLabel: string;
}

// 动态份额伸缩条渲染器：复用分段 DOM，按模式切换两段/多段布局并校验总片数守恒。
export class ShareBarRenderer {
  // 缓存已创建的分段节点与图例数值节点，避免每帧重建 DOM。
  private segNodes: HTMLDivElement[] = [];
  private legendValueSpans: HTMLElement[] = [];
  private legendZoneIndices: number[] = [];
  // 记录分段结构签名与图例模式签名，用于判断是否需要重建节点树。
  private lastSignature = '';
  private lastLegendMode = '';

  constructor(
    private readonly bar: HTMLElement,
    private readonly legend: HTMLElement,
    private readonly summary: HTMLElement,
    private readonly checkBadge: HTMLElement,
  ) {}

  // 优先按 zoneId 精确匹配分区汇总，匹配不到时回退同下标项。
  private findSummary(summaries: readonly ZoneSummary[], z: ZoneConfig, index: number): ZoneSummary | undefined {
    return summaries.find((s) => s.zoneId === z.id) ?? summaries[index];
  }

  // 构建份额条分段列表：全局混放为“占用+FreePool”两段；分区模式为各区段加 FreePool，G3 模式额外拆出私闲与栈借。
  private buildSpecs(
    layoutMode: RenderLike['layoutMode'],
    freePoolFrames: number,
    totalFrames: number,
    summaries: readonly ZoneSummary[],
    zones: readonly ZoneConfig[],
  ): SegmentSpec[] {
    const specs: SegmentSpec[] = [];
    if (layoutMode === 'GLOBAL_POOL') {
      // 全局混放只用两段表达：非空闲占用 = 总片数 - FreePool，余下即公共池。
      const used = Math.max(0, totalFrames - freePoolFrames);
      specs.push({ key: 'global', kind: 'global', zoneIdx: -1, count: used, label: '全局混放占用（owner=-2）', shortLabel: '全局混放' });
      specs.push({ key: 'free', kind: 'free', zoneIdx: -1, count: freePoolFrames, label: '公共 FreePool', shortLabel: '公共池' });
      return specs;
    }
    zones.forEach((z, i) => {
      const s = this.findSummary(summaries, z, i);
      const owned = s?.ownedCount ?? 0;
      // 每个寿命区的非空业务/内核占用段；0 片分区段宽自然为 0。
      specs.push({ key: `z-${i}-owned`, kind: 'zone', zoneIdx: i, count: owned, label: `${z.labelName} 业务/非空占用`, shortLabel: `${z.shortName}区` });
      if (layoutMode === 'G3_QUOTA') {
        // G3 配额模式把一个区细分为业务占用、私有空闲配额、基础设施栈借用三类份额。
        const pf = s?.privateFreeCount ?? 0;
        const infra = s?.infrastructureInUseCount ?? 0;
        specs.push({ key: `z-${i}-pf`, kind: 'privateFree', zoneIdx: i, count: pf, label: `${z.labelName} 私有空闲配额`, shortLabel: `${z.shortName}私闲` });
        specs.push({ key: `z-${i}-infra`, kind: 'infra', zoneIdx: i, count: infra, label: `${z.labelName} 基础设施栈借用`, shortLabel: `${z.shortName}栈借` });
      }
    });
    // 分区模式末尾统一追加公共 FreePool 段。
    specs.push({ key: 'free', kind: 'free', zoneIdx: -1, count: freePoolFrames, label: '公共 FreePool', shortLabel: '公共池' });
    return specs;
  }

  // 应用分段配色与纹理：业务纯色、FreePool 深灰、全局混放灰蓝、私闲/栈借用 CSS 斜纹区分。
  private applySegmentStyle(node: HTMLDivElement, spec: SegmentSpec, zones: readonly ZoneConfig[]): void {
    const z = spec.zoneIdx >= 0 ? zones[spec.zoneIdx] : undefined;
    node.className = `share-seg share-${spec.kind}${spec.count === 0 ? ' is-zero' : ''}`;
    node.style.backgroundImage = 'none';
    node.style.backgroundColor = z?.colorHex ?? '#38BDF8';
    if (spec.kind === 'free') {
      node.style.backgroundColor = FREEPOOL_COLOR;
    } else if (spec.kind === 'global') {
      node.style.backgroundColor = GLOBAL_OWNER_COLOR;
    } else if (spec.kind === 'privateFree' && z) {
      // 私有空闲：24% 透明度底色叠同色 135 度重复斜线。
      node.style.backgroundColor = hexAlpha(z.colorHex, 0.24);
      node.style.backgroundImage = `repeating-linear-gradient(135deg, ${hexAlpha(z.colorHex, 0.72)} 0px, ${hexAlpha(z.colorHex, 0.72)} 2px, transparent 2px, transparent 6px)`;
    } else if (spec.kind === 'infra' && z) {
      // 栈借用：混入深色基调叠细斜纹以与业务占用区分。
      node.style.backgroundColor = mixHex(z.colorHex, '#334155', 0.45);
      node.style.backgroundImage = `repeating-linear-gradient(135deg, rgba(248,250,252,0.5) 0px, rgba(248,250,252,0.5) 1px, transparent 1px, transparent 5px)`;
    }
  }

  // 分段结构签名变化时才重建分段 DOM 骨架，并记录 segKey/segKind 等调试属性。
  private rebuildSegments(specs: readonly SegmentSpec[], signature: string): void {
    this.bar.replaceChildren();
    this.segNodes = specs.map((spec) => {
      const node = el('div', `share-seg share-${spec.kind}`);
      node.dataset.segKey = spec.key;
      node.dataset.segKind = spec.kind;
      node.dataset.zoneIdx = String(spec.zoneIdx);
      const text = el('span', 'share-seg-label');
      node.appendChild(text);
      this.bar.appendChild(node);
      return node;
    });
    this.lastSignature = signature;
  }

  // 重建图例项：全局混放只有两项；分区模式为各寿命区加 FreePool，G3 模式再追加纹理说明。
  private rebuildLegend(mode: string, zones: readonly ZoneConfig[]): void {
    this.legend.replaceChildren();
    this.legendValueSpans = [];
    this.legendZoneIndices = [];
    if (mode === 'GLOBAL_POOL') {
      // 全局混放图例只列全局占用与公共池两项，数值节点与分段一一对应。
      const items = [
        { cls: 'swatch-global', title: '全局混放占用（owner=-2）', idx: -1 },
        { cls: 'swatch-free', title: '公共 FreePool', idx: -2 },
      ];
      for (const item of items) {
        const chip = el('span', 'legend-chip');
        chip.appendChild(el('i', `swatch ${item.cls}`));
        chip.appendChild(document.createTextNode(item.title + ' '));
        const val = el('strong');
        chip.appendChild(val);
        this.legend.appendChild(chip);
        this.legendValueSpans.push(val);
        this.legendZoneIndices.push(item.idx);
      }
      this.lastLegendMode = mode;
      return;
    }

    // 分区模式：每个寿命区生成带色块与悬停档位说明的图例项。
    zones.forEach((z, i) => {
      const chip = el('span', 'legend-chip');
      chip.dataset.legendZone = String(i);
      chip.title = `${z.labelName} · classBucket=${z.classBucket} · 寿命区间档说明`;
      const sw = el('i', 'swatch');
      sw.style.backgroundColor = z.colorHex;
      chip.appendChild(sw);
      chip.appendChild(document.createTextNode(`${z.shortName}区(${z.classBucket}) `));
      const val = el('strong');
      chip.appendChild(val);
      this.legend.appendChild(chip);
      this.legendValueSpans.push(val);
      this.legendZoneIndices.push(i);
    });

    // 末尾追加公共 FreePool 图例项（用 -2 哨兵下标标识非寿命区项）。
    const freeChip = el('span', 'legend-chip');
    freeChip.appendChild(el('i', 'swatch swatch-free'));
    freeChip.appendChild(document.createTextNode('FreePool '));
    const freeVal = el('strong');
    freeChip.appendChild(freeVal);
    this.legend.appendChild(freeChip);
    this.legendValueSpans.push(freeVal);
    this.legendZoneIndices.push(-2);

    // G3 配额模式额外说明三种纹理含义（纯色、私闲斜纹、栈借斜纹）。
    if (mode === 'G3_QUOTA') {
      const notes = [
        ['swatch', '纯色=业务/内核非空占用'],
        ['swatch swatch-private-free', '同色半透明细斜纹=私有空闲配额'],
        ['swatch swatch-infra', '深色描边细斜纹=基础设施栈借用'],
      ] as const;
      for (const [cls, text] of notes) {
        const chip = el('span', 'legend-chip legend-texture');
        chip.appendChild(el('i', cls));
        chip.appendChild(document.createTextNode(text));
        this.legend.appendChild(chip);
      }
    }
    this.lastLegendMode = mode;
  }

  // 刷新份额条：按需重建骨架、按总片数换算各段百分比宽度、更新图例数值并做 Σ 守恒校验。
  update(
    layoutMode: RenderLike['layoutMode'],
    freePoolFrames: number,
    totalFrames: number,
    summaries: readonly ZoneSummary[],
    zones: readonly ZoneConfig[],
  ): void {
    const specs = this.buildSpecs(layoutMode, freePoolFrames, totalFrames, summaries, zones);
    // 分段签名由模式、分区 id/颜色与各段 key 组成，签名不变则复用 DOM 只改宽度。
    const signature = `${layoutMode}:${zones.map((z) => z.id + z.colorHex).join(',')}:${specs.map((s) => s.key).join(',')}`;
    if (signature !== this.lastSignature) this.rebuildSegments(specs, signature);
    if (layoutMode !== this.lastLegendMode || this.legendZoneIndices.length === 0) {
      this.rebuildLegend(layoutMode, zones);
    } else {
      // 防御性检查：图例色块数量与当前分区数不一致时同步重建图例。
      const firstZone = zones[0];
      const existingColors = Array.from(this.legend.querySelectorAll<HTMLElement>('[data-legend-zone] .swatch'))
        .map((n) => n.style.backgroundColor);
      if (firstZone && existingColors.length > 0 && existingColors.length !== zones.length) {
        this.rebuildLegend(layoutMode, zones);
      }
    }

    // 遍历所有分段累加片数 sum，同时按占总片数比例设置 flex 项宽度百分比。
    let sum = 0;
    specs.forEach((spec, i) => {
      const node = this.segNodes[i];
      if (!node) return;
      const count = Math.max(0, Math.round(spec.count));
      sum += count;
      const pct = totalFrames > 0 ? (count * 100) / totalFrames : 0;
      this.applySegmentStyle(node, { ...spec, count }, zones);
      node.style.width = `${pct.toFixed(6)}%`;
      // 原始片数与百分比写入 data 属性，便于自动化测试直接断言。
      node.dataset.count = String(count);
      node.dataset.percent = pct.toFixed(4);
      // 分段太窄（小于 7.5%）时不写内部文字以免溢出，完整信息放在 title 提示里。
      const label = node.firstElementChild as HTMLElement | null;
      if (label) setText(label, pct >= 7.5 ? `${spec.shortLabel} ${pct.toFixed(1)}%` : '');
      const ownerLabel = spec.label;
      node.title = `${ownerLabel}: ${count} / ${totalFrames} 片 (${pct.toFixed(2)}%)`;
    });

    if (layoutMode === 'GLOBAL_POOL') {
      // 全局混放摘要：两段图例分别填占用与 FreePool 占比，底部写明 n_global / f 恒等关系。
      const used = specs[0]?.count ?? 0;
      const usedNode = this.legendValueSpans[0];
      const freeNode = this.legendValueSpans[1];
      if (usedNode) setText(usedNode, `${((used * 100) / totalFrames).toFixed(1)}% (${used}片)`);
      if (freeNode) setText(freeNode, `${((freePoolFrames * 100) / totalFrames).toFixed(1)}% (${freePoolFrames}片)`);
      setText(this.summary, `全局混放投影 n_global / f = ${used} / ${freePoolFrames}（n_global + f = ${used + freePoolFrames}；owner=-2 格统一灰蓝，不伪装寿命区）`);
    } else {
      // 分区摘要：逐区填写图例数值，G3 模式展示“非空/私闲/栈借”三项明细，普通模式展示占比。
      zones.forEach((z, zi) => {
        const s = this.findSummary(summaries, z, zi);
        const target = this.legendValueSpans[zi];
        const owned = s?.ownedCount ?? 0;
        if (target) {
          if (layoutMode === 'G3_QUOTA') {
            setText(target, `${owned}非空/${s?.privateFreeCount ?? 0}私闲/${s?.infrastructureInUseCount ?? 0}栈借`);
          } else {
            setText(target, `${((owned * 100) / totalFrames).toFixed(1)}% (${owned}片)`);
          }
        }
      });
      // 最后一个图例数值节点固定对应 FreePool。
      const freeIdx = zones.length;
      const freeNode = this.legendValueSpans[freeIdx];
      if (freeNode) setText(freeNode, `${((freePoolFrames * 100) / totalFrames).toFixed(1)}% (${freePoolFrames}片)`);
      // 汇总双栈计数投影文本：各区 n_z、公共池 f 以及非空合计。
      const nzText = zones.map((z, zi) => {
        const s = this.findSummary(summaries, z, zi);
        return `${z.shortName} n_z=${s?.ownedCount ?? 0}`;
      }).join(' · ');
      setText(this.summary, `双栈计数投影 n_z / f：${nzText} ｜ 公共池 f = ${freePoolFrames} ｜ 非空合计 n_z = ${zones.reduce((acc, z, zi) => acc + (this.findSummary(summaries, z, zi)?.ownedCount ?? 0), 0)}`);
    }

    // 守恒校验徽标：所有分段片数之和必须严格等于总物理片数（默认 4096，即 Σ=4096）。
    const sumOk = sum === totalFrames;
    this.checkBadge.dataset.sumOk = sumOk ? 'true' : 'false';
    setText(this.checkBadge, sumOk ? `Σ=${totalFrames} 片守恒校验通过` : `Σ=${sum} ≠ ${totalFrames} 校验异常`);
  }
}
