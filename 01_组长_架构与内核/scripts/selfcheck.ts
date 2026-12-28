/**
 * 无头确定性自检。
 *
 * 运行固定种子并输出指纹，供桌面菜单和干净电脑验收时交叉核对。
 */
import { runBatch } from '../src/world/batch_entry';

// 固定三组验收种子，桌面自检和 Node 自检必须使用同一清单。
const seeds = [99, 100, 101];
for (const seed of seeds) {
  // 每组跑同一长度，输出只包含可跨机比较的 JSON 字段。
  const result = runBatch(seed, 10000);
  console.log(JSON.stringify({ seed: result.seed, fingerprint: result.fingerprint, errors: result.invariantErrors }));
}
