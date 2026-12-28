/**
 * 边界与公平性 AST 盲测（设计 §9.5、§9.6、§12.1 test_boundary_script_ast）。
 * 使用 .mjs 编写：vitest 自动执行，tsc --noEmit 不检查 .mjs。
 */
import { describe, test, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkBoundaries } from '../../../scripts/check_boundaries.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DIR_01 = path.resolve(TEST_DIR, '../..');
const REPO_ROOT = path.resolve(DIR_01, '..');
const BOUNDARY_SCRIPT = path.resolve(REPO_ROOT, 'scripts/check_boundaries.mjs');

const tempDirs = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeFixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'simos-boundary-test-'));
  tempDirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return root;
}

describe('边界与公平性 AST 检查（盲测）', () => {
  test('真实 01 源码 checkBoundaries() 返回 []，纯函数不退出测试进程', () => {
    expect(checkBoundaries()).toEqual([]);
    expect(checkBoundaries(DIR_01)).toEqual([]);
  });

  test('CLI 从仓库根、01 目录和无关临时目录运行都退出码 0（不依赖 process.cwd()）', () => {
    for (const cwd of [REPO_ROOT, DIR_01, os.tmpdir()]) {
      const res = spawnSync(process.execPath, [BOUNDARY_SCRIPT], { cwd, encoding: 'utf8', timeout: 30000 });
      expect(res.status, `cwd=${cwd} stderr=${res.stderr}`).toBe(0);
    }
  }, 60000);

  test('① 注释与普通字符串里的 Math.random/workloadHintForScenario/any 不报错，字符串里 "@ts-ignore" 也不误伤', () => {
    const root = makeFixture({
      'src/core/policy/a.ts': [
        '// 注释里 Math.random() workloadHintForScenario any 只是普通英文单词',
        '/* 多行注释 Date.now() performance.now() plannedHoldTicks */',
        "export const s1 = 'Math.random() workloadHintForScenario any @ts-ignore';",
        'export const s2 = "https://example.com/path";',
        'export const ok: number = 1;',
      ].join('\n'),
    });
    expect(checkBoundaries(root)).toEqual([]);
  });

  test('② 正则字面量 /[/*]/ 后接真实 Math.random() 必须被抓出（AST 不被正则欺骗）', () => {
    const root = makeFixture({
      'src/core/re.ts': 'const re = /[/*]/;\nexport const v = Math.random();\n',
    });
    const errs = checkBoundaries(root);
    expect(errs.some((e) => e.includes('Math.random'))).toBe(true);
  });

  test('③ 策略非白名单 import/export、动态 import、require 全部被抓，白名单全过', () => {
    const badRoot = makeFixture({
      'src/core/policy/bad_import.ts': "import { Kernel } from '../kernel';\nexport const a = Kernel;\n",
      'src/core/policy/bad_export.ts': "export * from '../process';\n",
      'src/core/policy/bad_dyn.ts': "export async function f() { return import('../memory/pool'); }\n",
      'src/core/policy/bad_req.ts': "export const k = require('../kernel');\n",
    });
    const errs = checkBoundaries(badRoot);
    expect(errs.length).toBe(4);
    expect(errs.some((e) => e.includes('../kernel'))).toBe(true);
    expect(errs.some((e) => e.includes('../process'))).toBe(true);
    expect(errs.some((e) => e.includes('../memory/pool'))).toBe(true);
    expect(errs.some((e) => e.includes('require("../kernel")'))).toBe(true);

    const goodRoot = makeFixture({
      'src/core/policy/ok1.ts': [
        "import type { PolicySwitches } from '../types';",
        "import { mulberry32 } from '../prng';",
        "import { selectZone } from './router';",
        "export * from './presets';",
        'export const x = 1;',
      ].join('\n'),
    });
    expect(checkBoundaries(goodRoot)).toEqual([]);
  });

  test('④ 策略读取未来真值字段（点访问、字符串下标、裸标识符）全部被抓', () => {
    const fields = ['willFreeAt', 'futureFreeTick', 'expectedLife', 'plannedDuration', 'lifetimeHint', 'workloadHintForScenario', 'plannedHoldTicks'];
    for (const field of fields) {
      const dotRoot = makeFixture({ 'src/core/policy/f1.ts': `export const f = (obj) => obj.${field};\n` });
      const elemRoot = makeFixture({ 'src/core/policy/f2.ts': `export const f = (req) => req['${field}'];\n` });
      expect(checkBoundaries(dotRoot).length, `dot ${field}`).toBeGreaterThan(0);
      expect(checkBoundaries(elemRoot).length, `elem ${field}`).toBeGreaterThan(0);
    }
  });

  test('⑤ as any、: any、数组 any[]、@ts-ignore 注释均被捕获（字符串 any 不误伤）', () => {
    const root = makeFixture({
      'src/world/a1.ts': 'export const a = {} as any;\n',
      'src/world/a2.ts': 'export const b: any = 1;\n',
      'src/world/a3.ts': 'export const c: any[] = [];\n',
      'src/world/a4.ts': '// @ts-ignore\nexport const d = 1;\n',
      'src/world/a5.ts': '/* @ts-expect-error */\nexport const e = 2;\n',
    });
    const errs = checkBoundaries(root);
    // a4/a5 若只含注释不含 any 也应各被注释检查抓 1 次
    expect(errs.length).toBe(5);
  });

  test('⑥ src/world/templates.ts 里写 Date.now() 以及 src/ui、src/core 写时钟随机源被抓出', () => {
    const root = makeFixture({
      'src/world/templates.ts': 'export const t = Date.now();\n',
      'src/ui/panel.ts': 'export const t = performance.now();\n',
      'src/core/rng.ts': 'export const r = Math.random();\n',
      'src/core/policy/time.ts': "import { selectZone } from './router';\nexport const t = Date.now();\n",
    });
    const errs = checkBoundaries(root);
    expect(errs.length).toBe(4);
    expect(errs.some((e) => e.includes('templates.ts') && e.includes('Date.now'))).toBe(true);
  });

  test('⑦ 非 tools 文件引用 oracle_policy（静态 import、export from、动态 import、require）全部被抓', () => {
    const root = makeFixture({
      'src/world/g1.ts': "import { decideOracleAllocation } from '../../tools/oracle_policy';\nexport const x = decideOracleAllocation;\n",
      'src/world/g2.ts': "export * from '../../tools/oracle_policy';\n",
      'src/core/g3.ts': "export async function f() { return import('../tools/oracle_policy'); }\n",
      'src/ui/g4.ts': "export const m = require('../../tools/oracle_policy');\n",
      'src/core/policy/g5.ts': "import { decideOracleAllocation } from '../../../tools/oracle_policy';\nexport const x = decideOracleAllocation;\n",
    });
    const errs = checkBoundaries(root);
    expect(errs.filter((e) => e.includes('oracle_policy')).length).toBe(5);
  });

  test('⑧ 策略 ./ 同目录白名单不得借 ./../ 或反斜杠跳目录逃逸', () => {
    const badRoot = makeFixture({
      'src/core/policy/esc1.ts': "import { k } from './../kernel';\nexport const a = k;\n",
      'src/core/policy/esc2.ts': "import { m } from './sub/../../memory/pool';\nexport const b = m;\n",
      'src/core/policy/esc3.ts': "import { w } from '.\\..\\world\\scenarios';\nexport const c = w;\n",
    });
    expect(checkBoundaries(badRoot).length).toBe(3);

    const okRoot = makeFixture({
      'src/core/policy/ok_sub.ts': [
        "import { selectZone } from './router';",
        "import { mulberry32 } from '../prng';",
        'export const ok = [selectZone, mulberry32(1)] as const;',
      ].join('\n'),
    });
    expect(checkBoundaries(okRoot)).toEqual([]);
  });

  test('⑨ 无同级 01–04 目录的合并单树中无参 CLI 真实扫描文件而非空转，且空目录拒绝假通过', () => {
    const root = makeFixture({
      'src/core/policy/ok.ts': "import type { ZoneId } from '../types';\nexport const v: ZoneId = 'Z_NORMAL';\n",
      'scripts/check_boundaries.mjs': fs.readFileSync(BOUNDARY_SCRIPT, 'utf8'),
    });
    // 脚本在合并单树 scripts/ 下需能解析 typescript 包：用 junction 指向仓库根 node_modules（无需管理员权限、跨盘可用）。
    const repoNm = path.join(REPO_ROOT, 'node_modules');
    const linkJunction = (dir) => {
      try {
        fs.symlinkSync(repoNm, path.join(dir, 'node_modules'), 'junction');
      } catch {
        fs.symlinkSync(repoNm, path.join(dir, 'node_modules'), 'dir');
      }
    };
    linkJunction(root);
    try {
      const good = spawnSync(process.execPath, [path.join(root, 'scripts/check_boundaries.mjs')], { cwd: os.tmpdir(), encoding: 'utf8', timeout: 30000 });
      expect(good.status, good.stderr).toBe(0);
      expect(good.stderr).toContain('合并单树目录');
      const match = /共 (\d+) 个源文件/.exec(good.stderr);
      expect(match, good.stderr).not.toBeNull();
      expect(Number(match[1])).toBeGreaterThan(0);

      // 在合并单树 src/core/policy 中塞入未来字段读取，无参 CLI 必须抓到并退出码 1。
      fs.writeFileSync(path.join(root, 'src/core/policy/bad.ts'), 'export const f = (o: Record<string, number>) => o.plannedHoldTicks;\n', 'utf8');
      const bad = spawnSync(process.execPath, [path.join(root, 'scripts/check_boundaries.mjs')], { cwd: os.tmpdir(), encoding: 'utf8', timeout: 30000 });
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain('plannedHoldTicks');

      // 若目录既无 01–04 子包又无 src/core 文件，无参 CLI 必须非 0 退出而不是打印通过。
      const emptyDir = makeFixture({ 'scripts/check_boundaries.mjs': fs.readFileSync(BOUNDARY_SCRIPT, 'utf8') });
      linkJunction(emptyDir);
      try {
        const empty = spawnSync(process.execPath, [path.join(emptyDir, 'scripts/check_boundaries.mjs')], { cwd: os.tmpdir(), encoding: 'utf8', timeout: 30000 });
        expect(empty.status).toBe(1);
      } finally {
        try { fs.unlinkSync(path.join(emptyDir, 'node_modules')); } catch {}
      }
    } finally {
      // Windows 下先解除目录联接再交给统一临时目录清理，避免递归删除误触真实 node_modules。
      try { fs.unlinkSync(path.join(root, 'node_modules')); } catch {}
    }
  }, 60000);
});
