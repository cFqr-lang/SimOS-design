/**
 * 无头确定性自检 CLI（设计 §8.4）。
 * stdout 严格只打印 3 行 `seed=<n> fingerprint=<16hex>`，与桌面菜单自检共享同一实现。
 * 所有路径均通过模块相对 import 解析，与 process.cwd() 无关。
 */
// 四包镜像布局下引用 01 的 selfcheck；合并单树时 merge_mirror.mjs 自动归一为 ../src/world/selfcheck。
import { computeSelfcheckLines } from '../01_组长_架构与内核/src/world/selfcheck';

// 薄包装入口：计算与桌面菜单自检完全一致的 3 组种子指纹文本。
try {
  const lines = await computeSelfcheckLines();
  // stdout 严格只打印这 3 行指纹（seed=<n> fingerprint=<16hex>），供脚本逐行比对，绝不夹带其他日志。
  for (const line of lines) {
    console.log(line);
  }
} catch (err: unknown) {
  // 异常堆栈只写 stderr，stdout 不污染指纹契约，并以非 0 退出码结束进程。
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
}
