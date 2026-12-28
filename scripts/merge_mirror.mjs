/**
 * 根壳层 + 四包模块目录 → 单棵工程树 合并器（01 维护，设计 §9.2、§10.3、§11.1）。
 *
 * 当前仓库布局：
 *  - 仓库根存放桌面壳与统一工程入口：electron/、scripts/（01 脚本）、assets/、index.html、
 *    vite.config.ts、tsconfig.json、electron-builder.yml、afterPack.cjs、package.json；
 *  - 01–04 四个成员目录各自保存模块镜像子目录：src/、tests/，以及 03/04 的 tools/、04 的 experiments/ 与 scripts/run_experiments.ts。
 *
 * 合并规则（仅在目标目录生成合并副本，绝不修改仓库源文件）：
 *  - 先复制根壳层文件与目录，再把 01–04 的 src/tests/tools/experiments/scripts 子目录按相对路径并入单树对应位置；
 *  - 把源码中的跨包相对 import（../01_.../src/...、../../03_.../src/... 等）归一为单树内相对 import；
 *  - 生成单树 index.html（/src/ui/main.ts）、vite.config.ts（@ui → src/ui）、tsconfig.json 与 package.json；
 *  - 纯 Node 实现、零第三方依赖，可在 Docker `npm ci` 之前直接执行。
 *
 * CLI：node scripts/merge_mirror.mjs --repo-root <仓库根> --out <输出单树目录> [--version 1.0.0]
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const PACKAGE_DIR_NAMES = [
  '01_组长_架构与内核',
  '02_成员_进程线程与调度',
  '03_成员_内存管理与寿命策略',
  '04_成员_设备世界与可视化',
];

// 根壳层中属于桌面应用或构建配置的部分（合并时复制到单树根）。
const ROOT_SHELL_DIRS = ['electron', 'scripts', 'assets', 'packaging'];
const ROOT_SHELL_FILES = ['index.html', 'vite.config.ts', 'tsconfig.json', 'electron-builder.yml', 'afterPack.cjs'];
// 各成员目录中按镜像路径并入单树的模块子目录（不含各成员的 README/docs 等个人文档）。
const PACKAGE_MODULE_DIRS = ['src', 'tests', 'tools', 'experiments', 'scripts'];

const EXCLUDED_DIR_SEGMENTS = new Set(['node_modules', 'dist', 'release', 'results', '__pycache__', '.vite', '.vite-temp']);

function shouldCopyRel(rel) {
  if (!rel) return true;
  const segs = rel.split('/');
  if (segs.some((s) => EXCLUDED_DIR_SEGMENTS.has(s))) return false;
  if (rel.endsWith('.tsbuildinfo')) return false;
  return true;
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

function copyFilesFiltered(srcDir, dstDir, baseDir) {
  for (const src of walkFiles(srcDir)) {
    const rel = path.relative(srcDir, src);
    const relNorm = rel.split(path.sep).join('/');
    if (!shouldCopyRel(relNorm) || path.basename(rel) === '.gitkeep') continue;
    const dst = path.join(dstDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  void baseDir;
}

// 影响桌面应用打包产物的输入：四包 src/、根 electron/ 与 assets/、入口 HTML 与编译/打包配置。
function collectBuildInputFiles(repoRoot) {
  const files = [];
  for (const dirName of ['electron', 'assets']) {
    const dir = path.join(repoRoot, dirName);
    for (const f of walkFiles(dir)) {
      const rel = path.relative(dir, f).split(path.sep).join('/');
      if (shouldCopyRel(rel)) files.push([`${dirName}/${rel}`, f]);
    }
  }
  for (const rootFile of [...ROOT_SHELL_FILES, 'package.json', 'package-lock.json']) {
    const p = path.join(repoRoot, rootFile);
    if (fs.existsSync(p)) files.push([rootFile, p]);
  }
  for (const pkgName of PACKAGE_DIR_NAMES) {
    const srcDir = path.join(repoRoot, pkgName, 'src');
    for (const f of walkFiles(srcDir)) {
      const rel = path.relative(srcDir, f).split(path.sep).join('/');
      if (shouldCopyRel(rel)) files.push([`${pkgName}/src/${rel}`, f]);
    }
  }
  return files;
}

/** 计算应用全部构建输入（四包 src + 根壳层构建配置/资源 + 依赖清单）的确定性 SHA-256 摘要，写入 build-info.json 溯源。 */
export function computeSourceDigest(repoRoot) {
  const files = collectBuildInputFiles(path.resolve(repoRoot)).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const hash = crypto.createHash('sha256');
  for (const [name, file] of files) {
    hash.update(name, 'utf8');
    hash.update('\0');
    hash.update(fs.readFileSync(file));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function buildSingleTreeViteConfig() {
  return `/**
 * 合并单树 Vite 配置（由 scripts/merge_mirror.mjs 自动生成）。
 */
import { defineConfig } from 'vite';
import path from 'node:path';

const projectRoot = import.meta.dirname;

export default defineConfig({
  root: projectRoot,
  base: './',
  server: {
    fs: { allow: [projectRoot] },
  },
  resolve: {
    alias: {
      '@core': path.resolve(projectRoot, 'src/core'),
      '@ui': path.resolve(projectRoot, 'src', 'ui'),
      '@world': path.resolve(projectRoot, 'src/world'),
    },
  },
  build: {
    outDir: path.resolve(projectRoot, 'dist'),
    emptyOutDir: true,
  },
});
`;
}

function buildSingleTreeTsconfig() {
  return {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      strict: true,
      noUncheckedIndexedAccess: true,
      esModuleInterop: true,
      skipLibCheck: true,
      types: ['node', 'vitest/globals'],
      lib: ['ES2022', 'DOM'],
    },
    include: ['src/**/*.ts', 'scripts/**/*.ts', 'tools/**/*.ts', 'tests/**/*.ts'],
    exclude: ['node_modules', 'dist', 'release'],
  };
}

/** 在目标目录 outDir 中生成合并单树；返回归一化改动过的 TS 文件数。 */
export function mergeMirrorTree({ repoRoot, outDir, packageVersion = '1.0.0' }) {
  const resolvedRepo = path.resolve(repoRoot);
  const resolvedOut = path.resolve(outDir);

  for (const pkgName of PACKAGE_DIR_NAMES) {
    const dir = path.join(resolvedRepo, pkgName);
    if (!fs.existsSync(path.join(dir, 'src'))) {
      throw new Error(`缺少成员工作包目录或镜像结构不完整（找不到 src）：${dir}`);
    }
  }
  if (!fs.existsSync(path.join(resolvedRepo, 'scripts'))) {
    throw new Error(`找不到根 scripts 目录：${path.join(resolvedRepo, 'scripts')}`);
  }
  if (resolvedOut === resolvedRepo || resolvedOut.startsWith(resolvedRepo + path.sep)) {
    const relTop = path.relative(resolvedRepo, resolvedOut).split(path.sep)[0];
    if (PACKAGE_DIR_NAMES.includes(relTop) || ['scripts', 'electron', 'assets', 'src'].includes(relTop)) {
      throw new Error(`禁止把合并输出目录放进源目录内部：${resolvedOut}`);
    }
  }

  fs.mkdirSync(resolvedOut, { recursive: true });

  // 1. 复制根壳层目录与配置文件（跳过缓存目录）。
  for (const dirName of ROOT_SHELL_DIRS) {
    const srcDir = path.join(resolvedRepo, dirName);
    if (fs.existsSync(srcDir)) copyFilesFiltered(srcDir, path.join(resolvedOut, dirName), resolvedRepo);
  }
  for (const fileName of ROOT_SHELL_FILES) {
    const srcFile = path.join(resolvedRepo, fileName);
    if (fs.existsSync(srcFile)) fs.copyFileSync(srcFile, path.join(resolvedOut, fileName));
  }

  // 2. 按镜像相对路径并入四个成员目录的模块子目录（src/tests/tools/experiments/scripts）。
  for (const pkgName of PACKAGE_DIR_NAMES) {
    const memberDir = path.join(resolvedRepo, pkgName);
    for (const sub of PACKAGE_MODULE_DIRS) {
      const subDir = path.join(memberDir, sub);
      if (!fs.existsSync(subDir)) continue;
      copyFilesFiltered(subDir, path.join(resolvedOut, sub), memberDir);
    }
  }

  // 3. 归一所有 .ts 文件中的跨包 import 路径为单树内相对路径。
  let changedFiles = 0;
  const tsFiles = walkFiles(resolvedOut).filter((f) => f.endsWith('.ts') && !f.includes(`${path.sep}node_modules${path.sep}`));
  for (const file of tsFiles) {
    const canonDir = path.posix.dirname(path.relative(resolvedOut, file).split(path.sep).join('/'));
    const src = fs.readFileSync(file, 'utf8');
    const next = src.replace(
      /(['"])((?:\.\.\/)+0[1-4]_[^'"]+\/((?:src|tools|tests|scripts|experiments)\/[^'"]+))\1/g,
      (_m, quote, _spec, targetCanonical) => {
        let rel = path.posix.relative(canonDir, targetCanonical);
        if (!rel.startsWith('.')) rel = './' + rel;
        return `${quote}${rel}${quote}`;
      },
    );
    if (next !== src) {
      fs.writeFileSync(file, next, 'utf8');
      changedFiles += 1;
    }
  }

  // 4. 写入单树入口 HTML、Vite 配置、TS 配置与 package.json。
  const htmlPath = path.join(resolvedOut, 'index.html');
  if (fs.existsSync(htmlPath)) {
    const htmlSrc = fs.readFileSync(htmlPath, 'utf8');
    const htmlNext = htmlSrc.replace(/src="[^"]*0[1-4]_[^"]+\/src\/ui\/main\.ts"/, 'src="/src/ui/main.ts"');
    fs.writeFileSync(htmlPath, htmlNext, 'utf8');
  }
  fs.writeFileSync(path.join(resolvedOut, 'vite.config.ts'), buildSingleTreeViteConfig(), 'utf8');
  fs.writeFileSync(path.join(resolvedOut, 'tsconfig.json'), JSON.stringify(buildSingleTreeTsconfig(), null, 2) + '\n', 'utf8');
  fs.writeFileSync(
    path.join(resolvedOut, 'package.json'),
    JSON.stringify(
      {
        name: 'simos',
        version: packageVersion,
        private: true,
        type: 'module',
        description: 'SimOS 全形态操作系统仿真与寿命感知内存管理',
        author: 'SimOS Team',
        main: 'electron/main.cjs',
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  return { outDir: resolvedOut, changedTsFiles: changedFiles };
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const argv = process.argv.slice(2);
  const readArg = (flag, fallback) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  const scriptRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const repoRoot = readArg('--repo-root', scriptRepoRoot);
  const out = readArg('--out', '');
  const version = readArg('--version', '1.0.0');
  if (!out) {
    console.error('用法：node scripts/merge_mirror.mjs --repo-root <仓库根> --out <输出目录> [--version 1.0.0]');
    process.exit(1);
  }
  try {
    const res = mergeMirrorTree({ repoRoot, outDir: out, packageVersion: version });
    console.log(`镜像合并完成：${res.outDir}（归一化 TS 文件 ${res.changedTsFiles} 个）`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
