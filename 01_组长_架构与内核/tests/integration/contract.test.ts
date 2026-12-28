import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, test } from 'vitest';

const spec = new URL('../../../SimOS模拟操作系统详细设计方案-v2.5-最优定稿.md', import.meta.url);
const types = new URL('../../src/core/types.ts', import.meta.url);

function declarations(code: string): Map<string, string> {
  const source = ts.createSourceFile('contract.ts', code, ts.ScriptTarget.Latest, true);
  const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
  const result = new Map<string, string>();
  for (const statement of source.statements) {
    // 只对比类型声明，允许 types.ts 另外导出站点键生成函数。
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
      result.set(statement.name.text, printer.printNode(ts.EmitHint.Unspecified, statement, source));
    }
  }
  return result;
}

test('公共类型与 v2.5.5 设计正文一致', () => {
  const markdown = readFileSync(spec, 'utf8');
  // 每个标记定位一段共享契约，跳过正文中的用法示例。
  const markers = [
    'export type TaskState', 'export type ZoneId', 'export interface SlabPageInfo',
    'export type AllocChannel', 'export type DecisionReason', 'export type MicroInstr',
    'export interface IMemoryManager',
  ];
  const blocks = [...markdown.matchAll(/^```ts\r?\n([\s\S]*?)^```(?:\r?\n|$)/gm)]
    .map((match) => match[1] ?? '');
  const expectedCode = markers.map((marker) => {
    const matching = blocks.filter((block) => block.includes(marker));
    expect(matching, marker).toHaveLength(1);
    return matching[0];
  }).join('\n');
  expect(declarations(readFileSync(types, 'utf8'))).toEqual(declarations(expectedCode));
});
