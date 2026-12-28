// scripts/check_boundaries.mjs —— 基于 TypeScript AST 语法树检查（设计 v2.5.5 §9.5 权威逻辑）
// 不受注释、字符串、"https://" 或正则字面量 /[/*]/ 干扰。
// 导出纯函数 checkBoundaries(rootDir): string[] 供 Vitest 直接单测（绝不在函数内 process.exit）；仅在命令行入口失败时退出。
// defaultRoot 锚定本脚本所在的仓库根（或合并单树根），因此无论 cwd 在哪里，默认扫描的都是该根下各包 src/core、src/ui、src/world。
import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 脚本固定位于根（或合并单树根）的 scripts/ 目录下，上级目录即扫描基准根。
const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 递归收集目录下全部 .ts / .tsx 文件路径；目录不存在时返回空集便于按需扫描子目录。
function walkTs(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  // 对文件名排序后再遍历，使扫描与报错顺序跨平台、跨文件系统保持确定。
  for (const name of fs.readdirSync(dir).slice().sort()) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) walkTs(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

// 策略层严禁出现的未来寿命/负载提示字段名集合：防止策略借负载模板预填信息“偷看未来”破坏公平性。
const FORBIDDEN_POLICY_IDS = new Set([
  'willFreeAt', 'futureFreeTick', 'expectedLife', 'plannedDuration', 'lifetimeHint', 'workloadHintForScenario',
  // 同时封禁 §6.5 计划持有期字段名，防止策略层通过参数别名读到未来释放计划
  'plannedHoldTicks',
]);
// 策略层模块导入白名单：允许同目录 ./ 模块（严禁 ./../kernel 之类借 ./ 前缀跳出策略目录），以及指向 01 公共契约 types 与内核随机源 prng 的规范路径（兼容四目录直连的跨包相对 import）。
const ALLOWED_POLICY_IMPORT = (spec) => {
  const norm = spec.replace(/\\/g, '/');
  const rest = norm.slice(2);
  const sameDirImport = norm.startsWith('./') && rest.length > 0 && !rest.startsWith('/') && !rest.split('/').includes('..');
  return sameDirImport || spec === '../types' || spec === '../prng' || /(?:^|\/)src\/core\/(?:types|prng)$/.test(norm);
};

// 只从 AST 确认的注释区间里检测 @ts-ignore / @ts-expect-error，字符串字面量中的同名文本不误伤，正则 /[/*]/ 也不干扰。
function collectComments(sf, code) {
  // 同一注释区间可能被相邻节点的 leading/trailing 同时扫到，用起点 pos 去重避免重复记录。
  const seen = new Set();
  const comments = [];
  const pushRange = (ranges) => {
    for (const r of ranges ?? []) {
      if (!seen.has(r.pos)) {
        seen.add(r.pos);
        comments.push(code.slice(r.pos, r.end));
      }
    }
  };
  // 前导注释从 getFullStart（含前导 trivia 的起点）查，尾部同行注释从节点末尾 getEnd 查，再递归全部子节点。
  const visitComments = (node) => {
    pushRange(ts.getLeadingCommentRanges(code, node.getFullStart()));
    pushRange(ts.getTrailingCommentRanges(code, node.getEnd()));
    ts.forEachChild(node, visitComments);
  };
  visitComments(sf);
  // 文件末尾最后一条语句之后的尾注释不附属于任何节点尾部，需以 sf.end 额外补查一次。
  pushRange(ts.getLeadingCommentRanges(code, sf.end));
  return comments;
}

// 四包镜像目录完整清单（无参调用时逐包扫描合并错误，使拆分布局也能一次覆盖 01–04 全部源码）。
const allPackageRoots = [
  '01_组长_架构与内核',
  '02_成员_进程线程与调度',
  '03_成员_内存管理与寿命策略',
  '04_成员_设备世界与可视化',
]
  .map((name) => path.resolve(defaultRoot, name))
  .filter((dir) => fs.existsSync(path.join(dir, 'src')));

// 默认无参扫描的根目录列表：四包拆分布局返回全部工作包目录；合并后的单树（如临时打包目录、Docker /work）下
// 根目录内不存在 01_..04_ 子包目录，此时必须回退扫描脚本所在的单树 defaultRoot，绝不能因空数组 flatMap 而零文件空转假通过。
export function defaultScanRoots() {
  if (allPackageRoots.length > 0) return allPackageRoots;
  return fs.existsSync(path.join(defaultRoot, 'src/core')) ? [defaultRoot] : [];
}

// 收集指定单根下参与检查的源文件集合（策略文件与运行时文件的并集去重），供纯函数检查与 CLI 计数共用。
function collectScanFiles(resolvedRoot) {
  const policyDir = path.resolve(resolvedRoot, 'src/core/policy');
  const policyFiles = new Set(walkTs(policyDir).map((f) => path.resolve(f)));
  const runtimeFiles = [
    ...walkTs(path.join(resolvedRoot, 'src/core')),
    ...walkTs(path.join(resolvedRoot, 'src/ui')),
    ...walkTs(path.join(resolvedRoot, 'src/world')), // 负载模板同样严禁 Math.random / Date.now
  ].map((f) => path.resolve(f));
  return { policyFiles, allFiles: new Set([...policyFiles, ...runtimeFiles]) };
}

// 纯函数边界检查入口：返回错误描述字符串数组（空数组代表通过），自身绝不调用 process.exit，方便单测断言。
// 不传 rootDir 时自动识别四包拆分布局或合并单树布局；显式传入 rootDir 时仅扫描该单根目录（保持夹具单测行为不变）。
export function checkBoundaries(rootDir) {
  if (rootDir === undefined) {
    const roots = defaultScanRoots();
    if (roots.length === 0) {
      return [`未找到任何可扫描的工作包或 src/core 目录（脚本锚定目录 ${defaultRoot}），拒绝零文件空转通过`];
    }
    return roots.flatMap((pkgRoot) => checkBoundaries(pkgRoot));
  }
  const resolvedRoot = path.resolve(rootDir);
  const errors = [];
  // 统一把绝对路径转成相对扫描根的路径用于报错展示，跨机器日志可读且稳定。
  const rel = (f) => path.relative(resolvedRoot, f);
  const { policyFiles, allFiles } = collectScanFiles(resolvedRoot);

  for (const file of allFiles) {
    const code = fs.readFileSync(file, 'utf8');
    const isPolicy = policyFiles.has(file);
    // 第 4 参 setParentNodes=true 建立父指针，保证 forEachChild 遍历及语法节点判定正常。
    const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
    // 只对 AST 确认的真实注释区间查绕过类型契约指令，字符串字面量或正则里的同形字符不会误判。
    const comments = collectComments(sf, code);
    if (comments.some((c) => /@ts-ignore|@ts-expect-error/.test(c))) {
      errors.push(`${rel(file)}: 禁止使用 @ts-ignore / @ts-expect-error 绕过类型契约`);
    }

    // 深度优先递归访问语法树每个节点；规则全部基于 AST 节点类型而非字符串搜索，抗注释与文本干扰。
    const visit = (node) => {
      // 1. import / export ... from 静态与导出转发
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        // 策略文件只能引用白名单相对模块，切断对场景模板、fs、网络等外部依赖的静态引入。
        if (isPolicy && !ALLOWED_POLICY_IMPORT(spec)) errors.push(`${rel(file)}: 策略层 import/export 非白名单模块 "${spec}"`);
        // 先知寿命档参考模块属于实验层隔离对象，非 tools/ 的 src/ 文件一律不得静态引用。
        if (!isPolicy && spec.includes('oracle_policy')) errors.push(`${rel(file)}: 非实验文件禁止引用 oracle_policy（仅 tools/ 允许）`);
      }
      // 2. 动态 import('...') 与 require('...') 以及时钟/随机调用
      if (ts.isCallExpression(node)) {
        // 动态 import() 在 AST 中是 expression.kind 为 ImportKeyword 的调用表达式，规则与静态 import 保持一致。
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
          const spec = node.arguments[0].text;
          if (isPolicy && !ALLOWED_POLICY_IMPORT(spec)) errors.push(`${rel(file)}: 策略层动态 import 非白名单模块 "${spec}"`);
          if (!isPolicy && spec.includes('oracle_policy')) errors.push(`${rel(file)}: 非实验文件禁止动态 import oracle_policy`);
        }
        // CommonJS require 同样禁止策略层使用（策略只允许白名单 ES import），并检查是否绕过隔离引入先知参考。
        if (ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
          const spec = node.arguments[0].text;
          if (isPolicy) errors.push(`${rel(file)}: 策略层禁止 require("${spec}")（只允许白名单 ES import）`);
          else if (spec.includes('oracle_policy')) errors.push(`${rel(file)}: 非实验文件禁止 require oracle_policy`);
        }
        // 取被调用表达式的源码文本精确匹配非确定性随机源与墙钟/单调时钟读取接口，保障仿真完全确定性。
        const callee = node.expression.getText(sf);
        if (callee === 'Math.random' || callee === 'Date.now' || callee === 'performance.now') {
          errors.push(`${rel(file)}: 核心/策略/界面/世界模板代码禁用 ${callee}()`);
        }
      }
      // 3. 策略层禁用未来寿命/场景提示标识符（含 obj.workloadHintForScenario 与 obj['workloadHintForScenario']）
      // 覆盖点号属性访问与裸变量标识符两种情况（两者在 AST 中都是 Identifier 节点）。
      if (isPolicy && ts.isIdentifier(node) && FORBIDDEN_POLICY_IDS.has(node.text)) {
        errors.push(`${rel(file)}: 策略层代码引用禁用字段标识 ${node.text}`);
      }
      // 额外拦截 obj['禁用字段'] 字符串字面量下标写法，防止把字段名放进字符串规避标识符检查。
      if (isPolicy && ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) && FORBIDDEN_POLICY_IDS.has(node.argumentExpression.text)) {
        errors.push(`${rel(file)}: 策略层通过字符串下标访问禁用字段 ${node.argumentExpression.text}`);
      }
      // 4. 全库禁止 any 关键字（as any、: any 均为 SyntaxKind.AnyKeyword 节点）
      if (node.kind === ts.SyntaxKind.AnyKeyword) {
        errors.push(`${rel(file)}: 禁止使用显式 any 类型（请补齐真实类型定义）`);
      }
      // 继续递归当前节点的所有直接子节点，确保嵌套在函数体、回调、条件表达式深处的违规节点也被检查。
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return errors;
}

// 仅在作为命令行脚本直接运行时读取可选根目录参数并打印结果；被 Vitest 等 import 时只导出纯函数不退出进程。
const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const targetRoot = process.argv[2] ? path.resolve(process.argv[2]) : undefined;
  const errs = checkBoundaries(targetRoot);
  if (errs.length) {
    console.error(errs.join('\n'));
    process.exit(1);
  }
  const roots = targetRoot !== undefined ? [targetRoot] : defaultScanRoots();
  const fileCount = roots.reduce((sum, r) => sum + collectScanFiles(path.resolve(r)).allFiles.size, 0);
  if (fileCount === 0) {
    console.error('边界检查扫描到 0 个源文件，拒绝空转通过（请检查目录布局与脚本位置）。');
    process.exit(1);
  }
  const scopeLabel = targetRoot !== undefined
    ? targetRoot
    : (allPackageRoots.length > 0 ? '01–04 全部工作包目录' : `合并单树目录（${defaultRoot}）`);
  console.error(`边界与公平性 AST 检查通过（扫描范围：${scopeLabel}，共 ${fileCount} 个源文件；导入白名单/未来字段/随机源时钟/any/oracle 隔离全部通过）`);
}
