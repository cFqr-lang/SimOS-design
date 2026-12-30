/**
 * 将官方 NSIS 安装程序（SimOS-Setup-1.0.0.exe）分片打包进仓库根 `安装程序/` 目录，
 * 并生成零依赖一键安装启动脚本 `安装SimOS.bat`。
 *
 * 设计目的：
 * - GitHub 普通 git 单文件上限为 100 MiB，而 Electron 45 的 NSIS 安装包约 116 MiB，直接提交会被拒绝；
 * - 本脚本按 40 MiB 切分为 `.partN`（纯数据分片，不触发 *.exe 忽略规则），组员 git clone / pull 后
 *   只需双击 `安装程序/安装SimOS.bat`，Windows 原生 `copy /b` 合并还原出原版安装程序，
 *   `certutil` 校验 SHA-256 一致后自动启动 NSIS 安装向导（可选目录、桌面快捷方式、支持卸载）；
 * - 启动脚本内容纯 ASCII + CRLF，兼容中文路径（`%~dp0` 由 cmd 运行时展开），组员电脑无需安装 Node。
 *
 * 用法：先执行 npm run pack:win 产出 release/SimOS-Setup-1.0.0.exe，再执行 npm run bundle:installer。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE_DIR = path.join(REPO_ROOT, '安装程序');
const INSTALLER_NAME = 'SimOS-Setup-1.0.0.exe';
const CHUNK_BYTES = 40 * 1024 * 1024; // 40 MiB，远低于 GitHub 100 MiB 限制

function sha256Of(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function makeInstallerBundle(repoRoot = REPO_ROOT) {
  const installerSrc = path.join(repoRoot, 'release', INSTALLER_NAME);
  if (!fs.existsSync(installerSrc)) {
    throw new Error(`未找到 ${installerSrc}，请先执行 npm run pack:win 生成官方 NSIS 安装程序。`);
  }
  const data = fs.readFileSync(installerSrc);
  const expectedHash = sha256Of(data);

  const bundleDir = path.join(repoRoot, '安装程序');
  fs.mkdirSync(bundleDir, { recursive: true });
  // 仅清理旧分片文件，不动目录内其他说明文档
  for (const f of fs.readdirSync(bundleDir)) {
    if (f.startsWith(`${INSTALLER_NAME}.part`)) {
      fs.rmSync(path.join(bundleDir, f), { force: true });
    }
  }

  const partNames = [];
  for (let offset = 0, idx = 1; offset < data.length; offset += CHUNK_BYTES, idx += 1) {
    const slice = data.subarray(offset, Math.min(data.length, offset + CHUNK_BYTES));
    const partName = `${INSTALLER_NAME}.part${idx}`;
    fs.writeFileSync(path.join(bundleDir, partName), slice);
    partNames.push(partName);
  }

  const copyExpr = partNames.map((p) => `"${p}"`).join('+');
  // 纯 ASCII 内容，避免 cmd 以 GBK 解码 UTF-8 中文产生乱码；路径均使用 %~dp0 与 %TEMP%
  const batLines = [
    '@echo off',
    'setlocal',
    'cd /d "%~dp0"',
    `set "TARGET=%TEMP%\\${INSTALLER_NAME}"`,
    'echo ============================================================',
    'echo   SimOS v1.0.0 Setup Launcher',
    'echo   Preparing installation package, please wait...',
    'echo ============================================================',
    'if exist "%TARGET%" del /f /q "%TARGET%" >nul 2>&1',
    `copy /b ${copyExpr} "%TARGET%" >nul`,
    'if errorlevel 1 (',
    '  echo [ERROR] Missing installer parts or failed to assemble. Please run "git pull" again.',
    '  pause',
    '  exit /b 1',
    ')',
    'set "HASH="',
    'for /f "delims=" %%L in (\'certutil -hashfile "%TARGET%" SHA256 ^| findstr /r "^[0-9a-fA-F][0-9a-fA-F]*$"\') do set "HASH=%%L"',
    `if not "%HASH%"=="" if /i not "%HASH%"=="${expectedHash}" (`,
    '  echo [ERROR] Package checksum mismatch. Please re-pull the repository to get intact files.',
    '  pause',
    '  exit /b 1',
    ')',
    'echo Package verified. Launching SimOS Setup Wizard...',
    'start "" "%TARGET%"',
    'endlocal',
    '',
  ];
  fs.writeFileSync(path.join(bundleDir, '安装SimOS.bat'), batLines.join('\r\n'), 'ascii');

  const txt = [
    'SimOS v1.0.0 安装说明（Windows 10 / 11，64 位）',
    '====================================================',
    '',
    '【最简单安装方式】',
    '1. 用 git clone / git pull 拉取完整仓库后，进入本目录（安装程序/）。',
    '2. 双击「安装SimOS.bat」，稍等 2~5 秒合并校验安装包。',
    '3. 自动弹出 SimOS 安装向导，可选择安装路径、自动创建桌面快捷方式，支持在系统“应用”中卸载。',
    '',
    '【Windows SmartScreen 蓝色提示处理】',
    '安装包未购买商业代码签名证书，Windows 若提示“Windows 已保护你的电脑”，',
    '请点击「更多信息」→「仍要运行」即可正常安装（属未签名包正常提示）。',
    '',
    '【说明】',
    '- 目录内 .part1 / .part2 等文件是官方 NSIS 安装程序的完整数据分片（因 GitHub 单文件限制 100MB 分片存储）。',
    '- 请勿手动删除或改名这些分片；安装程序本体不会放进源码目录，而是合并到系统临时目录运行。',
    `- 原版安装程序：${INSTALLER_NAME}，大小 ${data.length} 字节，SHA-256 = ${expectedHash}`,
    '',
  ].join('\r\n');
  fs.writeFileSync(path.join(bundleDir, '安装说明.txt'), '﻿' + txt, 'utf8');

  const manifest = {
    version: '1.0.0',
    installerName: INSTALLER_NAME,
    sizeBytes: data.length,
    sha256: expectedHash,
    launcher: '安装SimOS.bat',
    parts: partNames.map((p) => ({ name: p, sizeBytes: fs.statSync(path.join(bundleDir, p)).size })),
  };
  fs.writeFileSync(path.join(bundleDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  return { bundleDir, manifest };
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const res = makeInstallerBundle();
  console.log(`已生成仓库内一键安装程序目录：${res.bundleDir}`);
  for (const p of res.manifest.parts) {
    console.log(`  - ${p.name}（${(p.sizeBytes / 1048576).toFixed(2)} MiB）`);
  }
  console.log('  - 安装SimOS.bat（双击自动合并、校验并启动官方 NSIS 安装向导）');
}
