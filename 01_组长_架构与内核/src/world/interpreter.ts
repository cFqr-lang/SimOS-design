/**
 * 微指令解释器。
 *
 * 装载阶段先为原始静态指令生成 siteTag，再展开 LOOP。展开副本只携带
 * 原始 siteTag，因此 allocSiteId 不会混入循环次数或动态 pc。
 *
 * 解释器只负责控制流和 ExecContext，系统调用副作用通过 ExecHost 窄接口
 * 执行。阻塞调用保持当前 pc 不前进，唤醒后的恢复由调用方把结果写入
 * pendingOp.pendingResult 后再次调用 step。
 */
import type { ExecContext, ExecHost, LoadedInstr, MicroInstr, SyscallStepStatus } from '../core/types';

export function loadFunction(instructions: MicroInstr[]): LoadedInstr[] {
  // 结果数组是运行期唯一读取的扁平指令表。
  const result: LoadedInstr[] = [];

  const append = (items: MicroInstr[], prefix: string): void => {
    // 原始数组下标参与 siteTag，LOOP 副本只继承该静态来源标签。
    items.forEach((instruction, index) => {
      const siteTag = prefix + 'I' + index;
      if (instruction.op === 'LOOP') {
        // 展开阶段复制 body，运行期不会再解释 LOOP 控制结构。
        for (let repeat = 0; repeat < instruction.times; repeat += 1) {
          append(instruction.body, siteTag + 'L' + repeat + ':');
        }
        return;
      }
      result.push({ instr: instruction, siteTag });
    });
  };

  append(instructions, '');
  return result;
}

export type ScriptTable = ReadonlyMap<string, LoadedInstr[]>;

export function stepContext(
  context: ExecContext,
  scripts: ScriptTable,
  host: ExecHost,
  pid: number,
  kseId: number,
  utid: number | null,
): SyscallStepStatus {
  // 找不到脚本或 pc 越界时按执行流结束处理，避免死循环。
  const script = scripts.get(context.currentFunc);
  if (!script) return { state: 'TERMINATED', result: 0 };

  const loaded = script[context.pc];
  if (!loaded) return { state: 'TERMINATED', result: 0 };

  const instruction = loaded.instr;
  if (instruction.op === 'CALL') {
    // CALL 保存调用方下一条指令，返回时恢复原函数和 pc。
    context.callFrames.push({ func: context.currentFunc, returnPc: context.pc + 1 });
    context.currentFunc = instruction.func;
    context.pc = 0;
    return { state: 'COMPLETED', result: 0 };
  }

  if (instruction.op === 'RETURN') {
    // 空调用栈 RETURN 等价于执行流结束。
    const frame = context.callFrames.pop();
    if (!frame) return { state: 'TERMINATED', result: 0 };
    context.currentFunc = frame.func;
    context.pc = frame.returnPc;
    return { state: 'COMPLETED', result: 0 };
  }

  // 副作用由 Host 执行，解释器只根据结果推进或保留 pc。
  const status = host.submitInstruction({ instr: instruction, context, pid, kseId, utid, siteTag: loaded.siteTag });
  if (status.state === 'COMPLETED') context.pc += 1;
  if (status.state === 'TERMINATED') context.pc = script.length;
  return status;
}
