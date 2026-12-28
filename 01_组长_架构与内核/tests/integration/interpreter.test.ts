import { describe, expect, test } from 'vitest';
import { loadFunction, stepContext } from '../../src/world/interpreter';
import type { ExecContext, ExecHost, SyscallInstr, SyscallStepStatus } from '../../src/core/types';

function context(): ExecContext {
  return { pc: 0, currentFunc: 'main', localVars: new Map(), callFrames: [], pendingOp: null, nextOpSeq: 0, lastSyscallResult: 0, rngState: 1 };
}

describe('微指令解释器', () => {
  test('CALL/RETURN 恢复调用点并保持静态站点标签', () => {
    const scripts = new Map([
      ['main', loadFunction([{ op: 'CALL', func: 'worker' }, { op: 'EXIT' }])],
      ['worker', loadFunction([{ op: 'MALLOC', size: 64, saveAs: 'buf' }, { op: 'RETURN' }])],
    ]);
    const calls: SyscallInstr[] = [];
    const host: ExecHost = {
      getFunction: (name) => scripts.get(name) ?? [],
      submitInstruction(request): SyscallStepStatus {
        calls.push(request);
        return { state: 'COMPLETED', result: 1 };
      },
    };
    const exec = context();
    stepContext(exec, scripts, host, 1, 1, null);
    stepContext(exec, scripts, host, 1, 1, null);
    stepContext(exec, scripts, host, 1, 1, null);
    expect(calls[0]?.siteTag).toBe('I0');
    expect(exec.currentFunc).toBe('main');
    expect(exec.pc).toBe(1);
  });
});
