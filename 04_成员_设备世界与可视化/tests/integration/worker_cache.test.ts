/**
 * P0-1（X-04-01）回归测试：验证跑批 worker bundle 缓存哈希能感知非入口上游依赖源码改动。
 */
import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureWorkerBundlePath, ensureWorkerBundlePathForEntry } from '../../tools/run_experiments';

describe('run_experiments worker bundle 缓存哈希（X-04-01）', () => {
  test('真实 batch_worker 打包幂等复用，且内联 01/03/04 上游依赖', () => {
    const p1 = ensureWorkerBundlePath();
    const p2 = ensureWorkerBundlePath();
    expect(p1).toBe(p2);
    expect(fs.existsSync(p1)).toBe(true);
    expect(path.basename(p1)).toMatch(/^simos-batch-worker-[0-9a-f]{16}\.cjs$/);
    const bundled = fs.readFileSync(p1, 'utf8');
    // 确认产物内已真实内联 01(batch_entry) / 03(oracle_policy) / 04(scenarios) 逻辑，而非缺路径漏打包
    expect(bundled).toContain('runExperimentJob');
    expect(bundled).toContain('decideOracleAllocation');
    expect(bundled).toContain('buildScenarioPlan');
  });

  test('入口文件字节完全不变，仅修改被导入依赖文件后缓存路径必然改变', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'simos-worker-hash-test-'));
    const createdBundles: string[] = [];
    try {
      const entryFile = path.join(tmpDir, 'entry.ts');
      const depFile = path.join(tmpDir, 'dep.ts');
      // entry.ts 本身全文固定，只改被导入的 dep.ts 内容，模拟 03/01 上游模块更新场景
      fs.writeFileSync(entryFile, "import { getTag } from './dep';\nexport const out = getTag();\n", 'utf8');
      fs.writeFileSync(depFile, "export function getTag(): string { return 'DEP_V1_ORIGINAL'; }\n", 'utf8');

      const bundle1 = ensureWorkerBundlePathForEntry(entryFile);
      createdBundles.push(bundle1);
      expect(fs.existsSync(bundle1)).toBe(true);
      expect(fs.readFileSync(bundle1, 'utf8')).toContain('DEP_V1_ORIGINAL');

      fs.writeFileSync(depFile, "export function getTag(): string { return 'DEP_V2_MODIFIED'; }\n", 'utf8');
      const bundle2 = ensureWorkerBundlePathForEntry(entryFile);
      createdBundles.push(bundle2);
      expect(fs.existsSync(bundle2)).toBe(true);
      expect(bundle2).not.toBe(bundle1);
      expect(fs.readFileSync(bundle2, 'utf8')).toContain('DEP_V2_MODIFIED');
    } finally {
      for (const b of createdBundles) {
        if (fs.existsSync(b)) fs.rmSync(b, { force: true });
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
