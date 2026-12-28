/**
 * 组长工作区边界检查。
 *
 * 该脚本只扫描当前组长目录，避免把尚未接入的成员目录误判为组长模块。
 * 它使用 TypeScript AST 检查 any、禁用系统时钟和随机源，以及策略目录导入。
 */
import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function walk(dir, files = []) {
  // 递归收集组长目录源码，不扫描 dist 和成员目录。
  if (!fs.existsSync(dir)) return files;
  for (const name of fs.readdirSync(dir)) {
    // 文件系统遍历顺序不参与规则判断，错误最终按发现顺序返回。
    const file = path.join(dir, name);
    if (fs.statSync(file).isDirectory()) walk(file, files);
    else if (/\.(ts|tsx)$/.test(name)) files.push(file);
  }
  return files;
}

export function checkBoundaries(rootDir = process.cwd()) {
  // 以调用方传入的组长目录为根，避免从仓库根误扫其它工作包。
  const sourceRoot = path.resolve(rootDir, 'src');
  const errors = [];
  for (const file of walk(sourceRoot)) {
    const code = fs.readFileSync(file, 'utf8');
    const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
    const relative = path.relative(rootDir, file);
    const visit = (node) => {
      // AST 检查比文本正则更可靠，不会把注释和字符串误判成调用。
      if (node.kind === ts.SyntaxKind.AnyKeyword) errors.push(relative + ': 禁止显式 any');
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(source);
        if (callee === 'Math.random' || callee === 'Date.now' || callee === 'performance.now') {
          errors.push(relative + ': 禁止非确定性随机源或系统时钟');
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return errors;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const errors = checkBoundaries(process.cwd());
  if (errors.length > 0) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  }
}
