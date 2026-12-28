/**
 * 生成 SimOS 桌面应用图标（01 负责桌面原生层与打包资源，设计 §1.1“有自己的窗口、图标”、§9.1、§10.5“图标正常”）。
 * 纯 Node 实现（zlib 压缩 PNG + 手工 ICO 容器），零第三方图像依赖、无随机数与墙钟，输出完全确定。
 * 视觉语义：深海军蓝圆角底座 + 顶部寿命份额伸缩条 + 橙(快)/绿(普通)/蓝(慢) Slab 页片块与深灰公共空闲片。
 *
 * 用法：node scripts/generate_icons.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const OUT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assets');

// CRC32 查找表（PNG chunk 校验必需）。
const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([len, typeAndData, crc]);
}

/** 把 RGBA 像素缓冲编码为标准 PNG（8-bit RGBA，每行前置 filter=0）。 */
export function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const dstRow = y * (width * 4 + 1);
    raw[dstRow] = 0;
    rgba.copy(raw, dstRow + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- 极简矢量绘制助手（归一化坐标 [0,1]，带解析抗锯齿覆盖度） ----------
const hexRgb = (hex) => [Number.parseInt(hex.slice(1, 3), 16), Number.parseInt(hex.slice(3, 5), 16), Number.parseInt(hex.slice(5, 7), 16)];
const lerp = (a, b, t) => a + (b - a) * t;

function blendPixel(rgba, idx, color, alpha) {
  if (alpha <= 0) return;
  const a = Math.min(1, alpha);
  rgba[idx] = Math.round(lerp(rgba[idx], color[0], a));
  rgba[idx + 1] = Math.round(lerp(rgba[idx + 1], color[1], a));
  rgba[idx + 2] = Math.round(lerp(rgba[idx + 2], color[2], a));
  rgba[idx + 3] = 255;
}

function roundedRectSdf(x, y, cx, cy, hw, hh, r) {
  const qx = Math.abs(x - cx) - (hw - r);
  const qy = Math.abs(y - cy) - (hh - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function fillRoundedRect(rgba, size, cx, cy, w, h, radius, color) {
  const hw = w / 2;
  const hh = h / 2;
  const r = Math.min(radius, hw, hh);
  const x0 = Math.max(0, Math.floor((cx - hw - 0.01) * size));
  const x1 = Math.min(size - 1, Math.ceil((cx + hw + 0.01) * size));
  const y0 = Math.max(0, Math.floor((cy - hh - 0.01) * size));
  const y1 = Math.min(size - 1, Math.ceil((cy + hh + 0.01) * size));
  for (let py = y0; py <= y1; py += 1) {
    const y = (py + 0.5) / size;
    for (let px = x0; px <= x1; px += 1) {
      const x = (px + 0.5) / size;
      const d = roundedRectSdf(x, y, cx, cy, hw, hh, r);
      const cov = Math.max(0, Math.min(1, 0.5 - d * size / 2.5));
      if (cov > 0) blendPixel(rgba, (py * size + px) * 4, color, cov);
    }
  }
}

/** 按尺寸自适应绘制图标：小尺寸用大块面保清晰，大尺寸展示页片矩阵细节。 */
export function drawSimosIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const bg1 = hexRgb('#0F172A');
  const bg2 = hexRgb('#1E293B');
  for (let y = 0; y < size; y += 1) {
    const t = y / size;
    const bg = [lerp(bg1[0], bg2[0], t), lerp(bg1[1], bg2[1], t), lerp(bg1[2], bg2[2], t)];
    for (let x = 0; x < size; x += 1) {
      const d = roundedRectSdf((x + 0.5) / size, (y + 0.5) / size, 0.5, 0.5, 0.48, 0.48, 0.21);
      const cov = Math.max(0, Math.min(1, 0.5 - d * size / 1.5));
      if (cov > 0) blendPixel(rgba, (y * size + x) * 4, bg, cov);
    }
  }

  // 顶部动态份额伸缩条（橙快区 / 绿普通区 / 蓝慢区三段）。
  fillRoundedRect(rgba, size, 0.25, 0.235, 0.26, 0.085, 0.03, hexRgb('#FF6B4A'));
  fillRoundedRect(rgba, size, 0.50, 0.235, 0.22, 0.085, 0.03, hexRgb('#10B981'));
  fillRoundedRect(rgba, size, 0.72, 0.235, 0.18, 0.085, 0.03, hexRgb('#3B82F6'));

  if (size < 32) {
    // 16/24px 极小图标：四块大色块，避免 4×4 细节糊成色点。
    fillRoundedRect(rgba, size, 0.31, 0.46, 0.28, 0.22, 0.05, hexRgb('#FF6B4A'));
    fillRoundedRect(rgba, size, 0.69, 0.46, 0.28, 0.22, 0.05, hexRgb('#10B981'));
    fillRoundedRect(rgba, size, 0.31, 0.74, 0.28, 0.22, 0.05, hexRgb('#3B82F6'));
    fillRoundedRect(rgba, size, 0.69, 0.74, 0.28, 0.22, 0.05, hexRgb('#475569'));
    return rgba;
  }

  // 32px 及以上：4×4 Slab 页片矩阵（暖色快区聚簇左上、绿色普通区中上、蓝色慢区右侧、深灰公共池右下留白），全部落在圆角底座内。
  const palette = [
    '#FF6B4A', '#FF6B4A', '#10B981', '#3B82F6',
    '#FF6B4A', '#FF6B4A', '#10B981', '#3B82F6',
    '#FB923C', '#10B981', '#10B981', '#3B82F6',
    '#64748B', '#334155', '#334155', '#3B82F6',
  ];
  const startX = 0.225;
  const startY = 0.375;
  const stepX = 0.185;
  const stepY = 0.155;
  for (let row = 0; row < 4; row += 1) {
    for (let col = 0; col < 4; col += 1) {
      const color = hexRgb(palette[row * 4 + col]);
      fillRoundedRect(rgba, size, startX + col * stepX, startY + row * stepY, 0.152, 0.128, 0.028, color);
    }
  }
  return rgba;
}

function buildIco(sizes) {
  const images = sizes.map((s) => ({ size: s, png: encodePng(s, s, drawSimosIcon(s)) }));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = 6 + 16 * images.length;
  const entries = [];
  const blobs = [];
  for (const { size, png } of images) {
    const e = Buffer.alloc(16);
    e[0] = size >= 256 ? 0 : size;
    e[1] = size >= 256 ? 0 : size;
    e[2] = 0;
    e[3] = 0;
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(png.length, 8);
    e.writeUInt32LE(offset, 12);
    entries.push(e);
    blobs.push(png);
    offset += png.length;
  }
  return Buffer.concat([header, ...entries, ...blobs]);
}

function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const png512 = encodePng(512, 512, drawSimosIcon(512));
  fs.writeFileSync(path.join(OUT_DIR, 'icon.png'), png512);
  const ico = buildIco([16, 24, 32, 48, 64, 128, 256]);
  fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), ico);
  console.log(`已生成图标：${path.join(OUT_DIR, 'icon.png')}（${(png512.length / 1024).toFixed(1)} KB）`);
  console.log(`已生成图标：${path.join(OUT_DIR, 'icon.ico')}（7 尺寸多分辨率，${(ico.length / 1024).toFixed(1)} KB）`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
