/**
 * afterPack：在打 dmg/zip 前对 macOS .app 执行本地 ad-hoc 签名。
 * 使用 context.appOutDir 天然覆盖 mac/（x64）与 mac-arm64/（arm64）。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

function runCodesign(appPath) {
  return new Promise((resolve, reject) => {
    execFile('codesign', ['--force', '--deep', '--sign', '-', appPath], (error, _stdout, stderr) => {
      if (error) {
        error.message = `${error.message}\n${stderr || ''}`;
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin' || process.platform !== 'darwin') return;
  const outDir = context.appOutDir;
  const appBundles = fs.readdirSync(outDir)
    .filter((name) => name.endsWith('.app'))
    .map((name) => path.join(outDir, name))
    .filter((fullPath) => fs.existsSync(fullPath));
  if (appBundles.length === 0) {
    throw new Error(`afterPack 未在 ${outDir} 找到待签名 .app 应用包`);
  }
  for (const appPath of appBundles) {
    await runCodesign(appPath);
    console.log(`[afterPack] 已完成 ad-hoc 签名: ${appPath}`);
  }
}

module.exports = afterPack;
module.exports.default = afterPack;
