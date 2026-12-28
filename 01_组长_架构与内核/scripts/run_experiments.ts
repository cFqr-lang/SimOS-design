/**
 * 薄 CLI 包装：转交 tools/run_experiments.ts 的 runExperimentCli 执行。
 * 保留此入口以兼容旧命令 `npx tsx scripts/run_experiments.ts`。
 */
import { runExperimentCli } from '../tools/run_experiments';

// 原样透传命令行参数（去掉 node 与脚本路径两个前缀），实际跑批逻辑全部委托给 tools/ 下的主跑批器。
runExperimentCli(process.argv.slice(2)).catch((err: unknown) => {
  // 失败时把错误堆栈写到 stderr 并置退出码 1，避免未捕获拒绝打印格式随 Node 版本漂移。
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
