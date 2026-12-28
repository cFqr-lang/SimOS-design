/**
 * 01 打包链路集成测试：四包镜像合并归一化、合并单树边界扫描非空转、源码摘要新鲜度判定与纯 Node ZIP 写入。
 * 设计依据：§9.2 镜像所有权、§9.5 边界扫描、§10.1/§10.3 打包交付契约（全部在临时目录执行，不触碰源码目录）。
 */
import { describe, test, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mergeMirrorTree, computeSourceDigest, PACKAGE_DIR_NAMES } from '../../../scripts/merge_mirror.mjs';
import { writeZipArchive, APP_VERSION } from '../../../scripts/pack_desktop.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DIR_01 = path.resolve(TEST_DIR, '../..');
const REPO_ROOT = path.resolve(DIR_01, '..');
const REPO_NM = path.join(REPO_ROOT, 'node_modules');

const tempDirs = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    // 先解除 node_modules junction（只删链接），再整体删除临时目录。
    const nm = path.join(dir, 'node_modules');
    try { fs.unlinkSync(nm); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function linkRepoNm(dir) {
  fs.symlinkSync(REPO_NM, path.join(dir, 'node_modules'), 'junction');
}

function walkTs(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkTs(p, out);
    else if (e.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

describe('01 打包与镜像合并链路（§9.2、§10.1、§10.3）', () => {
  test('四包合并为单树：镜像文件齐、跨包 import/HTML/Vite 配置归一、合并后边界扫描非零文件且通过', () => {
    const out = path.join(makeTemp('simos-merge-test-'), 'app');
    mergeMirrorTree({ repoRoot: REPO_ROOT, outDir: out, packageVersion: APP_VERSION });

    // 四个工作包的代表文件全部出现在单树对应位置。
    for (const rel of [
      'src/core/types.ts', 'src/core/kernel.ts',
      'src/core/scheduler.ts', 'src/core/sync_ipc.ts',
      'src/core/memory/manager.ts', 'src/core/policy/engine.ts', 'tools/oracle_policy.ts',
      'src/ui/view1.ts', 'src/ui/view3.ts', 'tools/run_experiments.ts', 'experiments/default_matrix.json',
      'electron/main.cjs', 'electron/preload.cjs', 'assets/icon.ico', 'assets/icon.png',
    ]) {
      expect(fs.existsSync(path.join(out, rel)), `缺少 ${rel}`).toBe(true);
    }

    // 合并后 TS 文件不应再残留跨包 01_..04_ import/export from 路径。
    const tsFiles = walkTs(path.join(out, 'src'));
    expect(tsFiles.length).toBeGreaterThan(30);
    for (const f of tsFiles) {
      const text = fs.readFileSync(f, 'utf8');
      expect(/\bfrom\s*['"][^'"]*0[1-4]_/.test(text), `跨包引用未归一: ${f}`).toBe(false);
    }
    expect(fs.readFileSync(path.join(out, 'index.html'), 'utf8')).toContain('src="/src/ui/main.ts"');
    expect(fs.readFileSync(path.join(out, 'vite.config.ts'), 'utf8')).toContain("path.resolve(projectRoot, 'src', 'ui')");
    expect(fs.readFileSync(path.join(out, 'scripts', 'selfcheck.ts'), 'utf8')).toContain("from '../src/world/selfcheck'");
    expect(JSON.parse(fs.readFileSync(path.join(out, 'package.json'), 'utf8')).version).toBe('1.0.0');
    expect(JSON.parse(fs.readFileSync(path.join(out, 'package.json'), 'utf8')).main).toBe('electron/main.cjs');

    // 合并单树无同级 01–04 目录，无参边界脚本必须走单树回退并真实扫描文件。
    linkRepoNm(out);
    const r = spawnSync(process.execPath, [path.join(out, 'scripts', 'check_boundaries.mjs')], { cwd: os.tmpdir(), encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain('合并单树目录');
    const m = /共 (\d+) 个源文件/.exec(r.stderr);
    expect(m).not.toBeNull();
    expect(Number(m[1])).toBeGreaterThanOrEqual(40);
  });

  test('computeSourceDigest 对应用构建输入敏感、对产物/文档/测试改动不敏感且跨调用稳定', () => {
    const fixture = makeTemp('simos-digest-test-');
    const pkg1 = path.join(fixture, PACKAGE_DIR_NAMES[0]);
    for (const d of ['src/core', 'docs', 'tests']) fs.mkdirSync(path.join(pkg1, d), { recursive: true });
    for (const d of ['electron', 'assets', 'dist']) fs.mkdirSync(path.join(fixture, d), { recursive: true });
    fs.writeFileSync(path.join(pkg1, 'src/core/a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(fixture, 'electron/main.cjs'), '// main 1\n');
    fs.writeFileSync(path.join(fixture, 'dist/bundle.js'), 'old dist');
    fs.writeFileSync(path.join(fixture, 'README.md'), '# v1\n');
    fs.writeFileSync(path.join(pkg1, 'README.md'), '# pkg1\n');
    fs.writeFileSync(path.join(pkg1, 'docs/note.md'), 'note 1\n');
    fs.writeFileSync(path.join(pkg1, 'tests/a.test.ts'), 'export {};\n');
    const d1 = computeSourceDigest(fixture);
    expect(d1).toMatch(/^[0-9a-f]{64}$/);
    expect(computeSourceDigest(fixture)).toBe(d1);

    // 改 dist 产物、README、docs 与 tests 都不改变桌面应用构建输入摘要。
    fs.writeFileSync(path.join(fixture, 'dist/bundle.js'), 'rebuilt dist');
    fs.writeFileSync(path.join(fixture, 'README.md'), '# v2\n');
    fs.writeFileSync(path.join(pkg1, 'README.md'), '# pkg1-v2\n');
    fs.writeFileSync(path.join(pkg1, 'docs/note.md'), 'note 2\n');
    fs.writeFileSync(path.join(pkg1, 'tests/a.test.ts'), 'export const x = 1;\n');
    expect(computeSourceDigest(fixture)).toBe(d1);

    // 改成员 src 源文件或根 electron 主进程文件立即改变摘要。
    fs.writeFileSync(path.join(pkg1, 'src/core/a.ts'), 'export const a = 2;\n');
    const d2 = computeSourceDigest(fixture);
    expect(d2).not.toBe(d1);
    fs.writeFileSync(path.join(fixture, 'electron/main.cjs'), '// main 2\n');
    expect(computeSourceDigest(fixture)).not.toBe(d2);
  });

  test('writeZipArchive 生成合法可解压 ZIP，含中文文件名 UTF-8 标志与 CRC32 校验', () => {
    const dir = makeTemp('simos-zip-test-');
    const zipPath = path.join(dir, 'test.zip');
    const contentA = Buffer.from('SimOS 交付说明：跨机一致性\n'.repeat(50), 'utf8');
    const contentB = Buffer.from([0, 1, 2, 3, 255, 254, 10, 13]);
    writeZipArchive(zipPath, [
      { name: 'readme-说明.txt', data: contentA },
      { name: 'data/blob.bin', data: contentB },
    ]);
    const buf = fs.readFileSync(zipPath);
    expect(buf.readUInt32LE(0)).toBe(0x04034b50);
    // 第 1 个条目 flags 带 bit 11（UTF-8 文件名）。
    expect(buf.readUInt16LE(6) & 0x0800).toBe(0x0800);
    const method = buf.readUInt16LE(8);
    const crc = buf.readUInt32LE(14);
    const compSize = buf.readUInt32LE(18);
    const uncompSize = buf.readUInt32LE(22);
    const nameLen = buf.readUInt16LE(26);
    const extraLen = buf.readUInt16LE(28);
    expect(buf.subarray(30, 30 + nameLen).toString('utf8')).toBe('readme-说明.txt');
    const dataStart = 30 + nameLen + extraLen;
    const inflated = zlib.inflateRawSync(buf.subarray(dataStart, dataStart + compSize));
    expect(inflated.equals(contentA)).toBe(true);
    expect(inflated.length).toBe(uncompSize);
    // 中央目录结束标识存在（EOCD 签名）。
    expect(buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))).toBeGreaterThan(0);
    expect(crc).toBeGreaterThan(0);
  });

  test('根 Electron 外壳严格对齐 §2.1/§9.3 标准窗口标题、六个标准菜单动作、preload 桥与图标文件', () => {
    const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'electron/main.cjs'), 'utf8');
    expect(mainSrc).toContain("const WINDOW_TITLE = 'SimOS — 可视化操作系统仿真平台';");
    for (const action of ['export-csv', 'export-config', 'toggle-run', 'step-10', 'reset-sim', 'self-fingerprint']) {
      expect(mainSrc.includes(`'${action}'`), `main.cjs 缺少标准菜单动作 ${action}`).toBe(true);
    }
    expect(mainSrc).toContain('contextIsolation: true');
    expect(mainSrc).toContain('nodeIntegration: false');
    expect(mainSrc).toContain("label: '导出实验汇总 CSV'");

    const preloadSrc = fs.readFileSync(path.join(REPO_ROOT, 'electron/preload.cjs'), 'utf8');
    expect(preloadSrc).toContain('contextBridge.exposeInMainWorld');
    for (const m of ['saveTextFile', 'showMessage', 'getPlatformInfo', 'onMenuAction']) {
      expect(preloadSrc).toContain(`${m}(`);
    }
    for (const asset of ['icon.ico', 'icon.png']) {
      const st = fs.statSync(path.join(REPO_ROOT, 'assets', asset));
      expect(st.size).toBeGreaterThan(1000);
    }
  });
});
