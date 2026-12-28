/**
 * SimOS 桌面软件统一打包编排（01 负责，设计 §9.3、§10.1–10.4、§11.1）。
 *
 * 流程（在系统临时目录合并根壳层与四包模块，绝不污染仓库源目录）：
 *   合并单树边界 AST 检查 → tsc --noEmit → Vite 生产构建 → electron-builder 打包；
 * 所有正式产物统一输出到仓库根 `release/`：
 *   - `npm run pack:win`      → SimOS-Portable-1.0.0.exe + SimOS-Setup-1.0.0.exe（方案 §10.3）；
 *   - `npm run pack:portable` → 仅构建 SimOS-Portable-1.0.0.exe（免 NSIS，较快）；
 *   - `npm run pack:mac`      → SimOS-1.0.0-arm64/x64.dmg 与 .zip（afterPack ad-hoc 签名）+ macOS首次打开说明.txt。
 * 每次打包写出 `release/build-info.json` 记录版本、commit、构建时间与源码 SHA-256 摘要。
 *
 * CLI（从仓库根执行）：
 *   npm run pack:win          # node scripts/pack_desktop.mjs --win [--zip]
 *   npm run pack:mac          # node scripts/pack_desktop.mjs --mac
 *   npm run pack:portable     # node scripts/pack_desktop.mjs --portable-only
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mergeMirrorTree, computeSourceDigest } from './merge_mirror.mjs';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const RELEASE_DIR = path.join(REPO_ROOT, 'release');
export const APP_VERSION = '1.0.0';

const requireFromRoot = createRequire(path.join(REPO_ROOT, 'package.json'));

/** 删除目录前先解除其中的符号链接/junction（只删链接本身），防止递归删除触碰真实 node_modules。 */
function cleanDirSafe(dir) {
  if (!fs.existsSync(dir)) return;
  const unlinkLinks = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) {
        try { fs.unlinkSync(p); } catch {}
      } else if (st.isDirectory()) {
        unlinkLinks(p);
      }
    }
  };
  unlinkLinks(dir);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}

function runStep(title, cmd, args, cwd, extraEnv = {}) {
  console.log(`\n>>> ${title}`);
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit', shell: false, env: { ...process.env, ...extraEnv } });
  if (r.error) throw new Error(`${title} 启动失败：${r.error.message}`);
  if (r.status !== 0) throw new Error(`${title} 失败（退出码 ${r.status ?? r.signal}），已中止打包。`);
}

function gitShortHead() {
  const r = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : 'unknown';
}

function ensureElectronDistForWin() {
  const electronPkgDir = path.dirname(requireFromRoot.resolve('electron/package.json'));
  const distDir = path.join(electronPkgDir, 'dist');
  const exePath = path.join(distDir, 'electron.exe');
  if (!fs.existsSync(exePath)) {
    // 设计 §9.1：Electron 45 取消 postinstall 自动下载，首次 require('electron') 触发按需下载。
    console.log('[Electron] 本地 dist 尚未就绪，执行 require("electron") 触发按需下载...');
    spawnSync(process.execPath, ['-e', "require('electron')"], { cwd: REPO_ROOT, stdio: 'inherit', env: process.env });
  }
  const electronVersion = JSON.parse(fs.readFileSync(path.join(electronPkgDir, 'package.json'), 'utf8')).version;
  return { electronDist: fs.existsSync(exePath) ? distDir : undefined, electronVersion };
}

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

/** 纯 Node 写标准 ZIP（deflateRawSync 压缩 + UTF-8 文件名标志 0x0800，固定 DOS 时间戳保证确定性）。 */
export function writeZipArchive(zipPath, entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const compressed = zlib.deflateRawSync(data, { level: 6 });
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x2821, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x2821, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  fs.writeFileSync(zipPath, Buffer.concat([...localParts, centralBuf, end]));
}

export function createDeliverableZip(releaseDir = RELEASE_DIR, filesToInclude) {
  filesToInclude = filesToInclude ?? [
    `SimOS-Portable-${APP_VERSION}.exe`,
    `SimOS-Setup-${APP_VERSION}.exe`,
    ...fs.readdirSync(releaseDir).filter((f) => f.startsWith(`SimOS-${APP_VERSION}-`) && (f.endsWith('.dmg') || f.endsWith('.zip'))),
    'macOS首次打开说明.txt',
    'build-info.json',
  ];
  const existing = filesToInclude.filter((name) => fs.existsSync(path.join(releaseDir, name)));
  if (!existing.includes('SimOS-Portable-1.0.0.exe')) {
    console.log('[交付 zip] 跳过：release/ 下尚无 SimOS-Portable-1.0.0.exe（请先执行 npm run pack:win）。');
    return null;
  }
  console.log(`\n>>> 生成交付压缩包 ${path.join(releaseDir, 'SimOS-v1.0.0-桌面软件交付包.zip')}`);
  const entries = existing.map((name) => ({ name, data: fs.readFileSync(path.join(releaseDir, name)) }));
  const zipPath = path.join(releaseDir, 'SimOS-v1.0.0-桌面软件交付包.zip');
  writeZipArchive(zipPath, entries);
  console.log(`交付包已生成：${zipPath}（含 ${entries.length} 个文件）`);
  return zipPath;
}

/**
 * 执行打包主流程，全部产物写入 release/。
 * @param {{ mode?: 'win' | 'mac' | 'portable-only', zip?: boolean }} [opts]
 */
export async function packDesktop(opts = {}) {
  const mode = opts.mode ?? 'win';
  if ((mode === 'win' || mode === 'portable-only') && process.platform !== 'win32') {
    throw new Error('Windows .exe 打包请在 Windows 主机（或 windows-latest CI runner）执行。');
  }
  if (mode === 'mac' && process.platform !== 'darwin') {
    throw new Error('macOS .dmg/.zip 打包请在 macOS 主机（或 macos-latest CI runner）执行；Windows 上请用 npm run pack:win。');
  }

  const sourceDigest = computeSourceDigest(REPO_ROOT);
  const startAt = Date.now();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'simos-pack-'));
  fs.mkdirSync(RELEASE_DIR, { recursive: true });

  try {
    const appDir = path.join(tmpRoot, 'app');
    mergeMirrorTree({ repoRoot: REPO_ROOT, outDir: appDir, packageVersion: APP_VERSION });

    // node_modules 放在 appDir 上一级（tmpRoot），避免被打进安装包，同时 tsc/vite/check_boundaries 向上解析可用。
    fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(tmpRoot, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');

    const builder = requireFromRoot('electron-builder');
    const yaml = requireFromRoot('js-yaml');

    runStep('① 合并单树边界与公平性 AST 检查', process.execPath, [path.join(appDir, 'scripts', 'check_boundaries.mjs')], appDir);
    const tscBin = path.join(path.dirname(requireFromRoot.resolve('typescript/package.json')), 'bin', 'tsc');
    runStep('② TypeScript 严格类型检查（tsc）', process.execPath, [tscBin, '-p', path.join(appDir, 'tsconfig.json'), '--noEmit'], appDir);
    const viteBin = path.join(path.dirname(requireFromRoot.resolve('vite/package.json')), 'bin', 'vite.js');
    runStep('③ Vite 前端生产构建', process.execPath, [viteBin, 'build', '--config', path.join(appDir, 'vite.config.ts')], appDir);

    console.log('\n>>> ④ electron-builder 打包桌面应用');
    const cfg = yaml.load(fs.readFileSync(path.join(appDir, 'electron-builder.yml'), 'utf8'));
    cfg.afterPack = path.join(appDir, 'afterPack.cjs');
    // electron-builder 的 win-unpacked/mac-unpacked 中间目录放进每次全新的临时目录，避免旧文件句柄占用或回收站清理失败；
    // 构建完成后只把正式交付文件拷入仓库根 release/，保持 release/ 目录干净。
    const tmpOut = path.join(tmpRoot, 'out');
    cfg.directories = { output: tmpOut };
    cfg.extraMetadata = { ...(cfg.extraMetadata || {}), version: APP_VERSION };

    process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
    if (mode === 'mac') {
      cfg.mac = { ...(cfg.mac || {}), identity: null };
    } else {
      const { electronDist, electronVersion } = ensureElectronDistForWin();
      cfg.electronVersion = electronVersion;
      if (electronDist) cfg.electronDist = electronDist;
      if (mode === 'portable-only') {
        cfg.win = { ...(cfg.win || {}), target: [{ target: 'portable', arch: ['x64'] }] };
      }
    }

    // 写回临时 electron-builder.yml 并不传 options.config/targets：避免 electron-builder 将传入 config 对象与磁盘 yml 做数组合并导致多打 NSIS。
    fs.writeFileSync(path.join(appDir, 'electron-builder.yml'), yaml.dump(cfg), 'utf8');
    await builder.build({ projectDir: appDir, publish: 'never' });

    const portableName = `SimOS-Portable-${APP_VERSION}.exe`;
    const setupName = `SimOS-Setup-${APP_VERSION}.exe`;
    const artifacts = [];

    // 从本次全新的临时输出目录复制正式交付物到仓库根 release/（只写本次真实构建出的文件，绝不拿旧文件充数）。
    for (const name of fs.readdirSync(tmpOut)) {
      const src = path.join(tmpOut, name);
      if (!fs.statSync(src).isFile()) continue;
      if (!/\.(exe|dmg|zip|blockmap)$/.test(name) && name !== 'macOS首次打开说明.txt') continue;
      const dst = path.join(RELEASE_DIR, name);
      fs.copyFileSync(src, dst);
      if (name.endsWith('.blockmap')) continue;
      artifacts.push(dst);
    }
    if (mode === 'win' || mode === 'portable-only') {
      const required = mode === 'win' ? [portableName, setupName] : [portableName];
      for (const name of required) {
        if (!fs.existsSync(path.join(RELEASE_DIR, name))) throw new Error(`打包结束但未找到 ${name}`);
      }
    } else {
      const txtDst = path.join(RELEASE_DIR, 'macOS首次打开说明.txt');
      fs.copyFileSync(path.join(REPO_ROOT, 'packaging', 'macOS首次打开说明.txt'), txtDst);
      artifacts.push(txtDst);
    }

    const info = {
      version: APP_VERSION,
      commit: gitShortHead(),
      builtAt: new Date().toISOString(),
      sourceDigest,
      mode,
      artifacts: artifacts.map((p) => path.basename(p)),
    };
    fs.writeFileSync(path.join(RELEASE_DIR, 'build-info.json'), JSON.stringify(info, null, 2) + '\n', 'utf8');
    artifacts.push(path.join(RELEASE_DIR, 'build-info.json'));

    if (opts.zip) {
      const zipPath = createDeliverableZip(RELEASE_DIR, [
        portableName,
        setupName,
        ...fs.readdirSync(RELEASE_DIR).filter((f) => f.startsWith(`SimOS-${APP_VERSION}-`) && (f.endsWith('.dmg') || f.endsWith('.zip'))),
        'macOS首次打开说明.txt',
        'build-info.json',
      ]);
      if (zipPath) artifacts.push(zipPath);
    }

    const secs = ((Date.now() - startAt) / 1000).toFixed(1);
    console.log(`\n打包成功（模式 ${mode}，总耗时 ${secs}s），交付产物位于 release/：`);
    for (const p of artifacts) {
      const mb = (fs.statSync(p).size / 1048576).toFixed(2);
      console.log(`  - ${p}（${mb} MB）`);
    }
    if (mode !== 'mac') {
      console.log(`现在可直接双击运行 release/${portableName}`);
    }
    return { artifacts };
  } finally {
    cleanDirSafe(tmpRoot);
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const argv = process.argv.slice(2);
  if (argv.includes('--zip-only')) {
    const p = createDeliverableZip(RELEASE_DIR);
    process.exit(p ? 0 : 1);
  }
  const mode = argv.includes('--mac') ? 'mac' : argv.includes('--portable-only') ? 'portable-only' : 'win';
  packDesktop({ mode, zip: argv.includes('--zip') }).catch((err) => {
    console.error('\n[打包失败] ' + (err && err.message ? err.message : String(err)));
    process.exit(1);
  });
}
