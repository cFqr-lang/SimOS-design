// SimOS 独立运行版一键重打包脚本
// 作用：在系统临时目录中把 01 / 02 / 03 / 04 四个工作包的代码合并为完整工程，
// 依次执行 tsc 类型检查、Vite 前端构建、electron-builder 便携 .exe 打包，
// 最后把生成的 SimOS.exe 复制回本脚本所在的独立运行目录。
// 全程不修改、不写入 01 / 02 / 03 / 04 四个源码工作包目录。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const RUN_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(RUN_DIR, '..');
const DIRS_01_04 = [
  '01_组长_架构与内核',
  '02_成员_进程线程与调度',
  '03_成员_内存管理与寿命策略',
  '04_成员_设备世界与可视化',
].map((d) => path.join(REPO_ROOT, d));

for (const d of DIRS_01_04) {
  if (!fs.existsSync(d)) {
    console.error(`[错误] 找不到工作包目录：${d}`);
    process.exit(1);
  }
}

// 固定使用纯英文临时路径，避免打包工具在非 ASCII 路径下出现兼容问题
const BUILD_ROOT = path.resolve(os.tmpdir(), 'simos-standalone-build');
const TMP_ROOT = path.resolve(os.tmpdir());
if (!BUILD_ROOT.startsWith(TMP_ROOT + path.sep) || BUILD_ROOT === TMP_ROOT) {
  throw new Error('临时构建路径校验失败：' + BUILD_ROOT);
}

const require = createRequire(path.join(REPO_ROOT, 'package.json'));

function cleanBuildRoot() {
  if (!fs.existsSync(BUILD_ROOT)) return;
  fs.rmSync(BUILD_ROOT, { recursive: true, force: true, maxRetries: 3 });
}

function runStep(title, cmd, args, cwd) {
  console.log(`\n>>> ${title}`);
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit', shell: false });
  if (r.status !== 0) {
    throw new Error(`${title} 失败（退出码 ${r.status}），已中止打包。`);
  }
}

async function main() {
  const startAt = Date.now();
  console.log('SimOS 开始从四个工作包合并代码并打包独立运行版...');
  cleanBuildRoot();
  fs.mkdirSync(BUILD_ROOT, { recursive: true });

  try {
    const appDir = path.join(BUILD_ROOT, 'app');
    const outDir = path.join(BUILD_ROOT, 'out');
    fs.mkdirSync(appDir, { recursive: true });

    // 1. 复制 01 基础工程（排除 node_modules、旧构建产物和缓存）
    fs.cpSync(DIRS_01_04[0], appDir, {
      recursive: true,
      filter: (src) => {
        const rel = path.relative(DIRS_01_04[0], src).split(path.sep).join('/');
        if (!rel) return true;
        const seg = rel.split('/');
        return !seg.some((s) => ['node_modules', 'dist', 'release', 'results', '__pycache__'].includes(s))
          && !rel.startsWith('reports/generated');
      },
    });

    // 2. 把 02 / 03 / 04 的镜像文件按原相对路径覆盖合并到 appDir（跳过 .gitkeep）
    for (const memberDir of DIRS_01_04.slice(1)) {
      const files = [];
      (function walk(d) {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else if (e.name !== '.gitkeep') files.push(p);
        }
      })(memberDir);
      for (const src of files) {
        const rel = path.relative(memberDir, src);
        const dst = path.join(appDir, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }
      console.log(`已合并 ${path.basename(memberDir)}`);
    }

    // 临时工程描述文件仅写在临时构建目录（依赖全由外部 node_modules 提供，不打包进安装包）
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify(
        {
          name: 'simos',
          version: '2.5.5',
          private: true,
          type: 'module',
          description: 'SimOS 全形态操作系统仿真与寿命感知内存管理',
          author: 'SimOS Team',
          main: 'electron/main.cjs',
        },
        null,
        2,
      ),
      'utf8',
    );

    // 在 appDir 的上一级放 node_modules 目录联接，供 tsc / vite 解析依赖；不放进 appDir 避免被打进包里
    fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(BUILD_ROOT, 'node_modules'), 'junction');

    // 3. 类型检查
    runStep(
      '① TypeScript 严格类型检查（tsc）',
      process.execPath,
      [require.resolve('typescript/bin/tsc'), '-p', path.join(appDir, 'tsconfig.json'), '--noEmit'],
      appDir,
    );

    // 4. Vite 构建前端到临时 appDir/dist
    runStep(
      '② Vite 前端生产构建',
      process.execPath,
      [path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--config', path.join(appDir, 'vite.config.ts')],
      appDir,
    );

    // 5. electron-builder 打包便携单文件 SimOS.exe（使用本地 Electron dist 与本地缓存，离线可打）
    console.log('\n>>> ③ electron-builder 生成独立便携桌面程序 SimOS.exe');
    const yaml = require('js-yaml');
    const cfg = yaml.load(fs.readFileSync(path.join(appDir, 'electron-builder.yml'), 'utf8'));
    cfg.afterPack = path.join(appDir, 'afterPack.cjs'); // Windows 下为空操作，传纯绝对路径防止按 cwd 解析
    cfg.directories = { app: appDir, output: outDir };
    cfg.electronDist = path.join(REPO_ROOT, 'node_modules', 'electron', 'dist');
    cfg.electronVersion = require(path.join(REPO_ROOT, 'node_modules', 'electron', 'package.json')).version;
    cfg.win = { ...(cfg.win || {}), target: [{ target: 'portable', arch: ['x64'] }] };
    cfg.portable = { ...(cfg.portable || {}), artifactName: 'SimOS.exe' };

    // 写回临时工程配置文件，保证 electron-builder 只读取这一份最终配置
    fs.writeFileSync(path.join(appDir, 'electron-builder.yml'), yaml.dump(cfg), 'utf8');
    const { build } = require('electron-builder');
    await build({ projectDir: appDir, publish: 'never' });

    const builtExe = path.join(outDir, 'SimOS.exe');
    if (!fs.existsSync(builtExe)) throw new Error('打包结束但未找到 SimOS.exe');

    const targetExe = path.join(RUN_DIR, 'SimOS.exe');
    fs.copyFileSync(builtExe, targetExe);
    const sizeMB = (fs.statSync(targetExe).size / 1048576).toFixed(1);
    const secs = ((Date.now() - startAt) / 1000).toFixed(1);
    console.log(`\n打包成功：${targetExe}（${sizeMB} MB，总耗时 ${secs}s）`);
    console.log('现在可以双击 启动SimOS.bat 或直接双击 SimOS.exe 运行。');
  } finally {
    // 无论成功失败都清理临时构建目录，保持工作区整洁
    try { cleanBuildRoot(); } catch (e) { console.warn('清理临时构建目录警告：', e.message); }
  }
}

main().catch((err) => {
  console.error('\n[打包失败] ' + (err && err.message ? err.message : String(err)));
  process.exit(1);
});
