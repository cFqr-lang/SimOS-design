/** F4 离线采样 worker：只读公开 Kernel/PolicyEngine 接口，不修改生产逻辑。 */
import { parentPort, workerData } from 'node:worker_threads';
import { Kernel } from '../../01_组长_架构与内核/src/core/kernel';
import { SITE_S6_BIZ } from '../src/world/templates';

interface TraceJob {
  groupId: 'G4_OURS' | 'A1_NO_PROFILE';
  seed: number;
  ticks: number;
}

const job = workerData as TraceJob;
const kernel = new Kernel({
  rootSeed: job.seed,
  cpuCount: 8,
  policyGroup: job.groupId,
  backgroundDaemons: true,
});
kernel.loadScenario('S6', job.seed);

const tick = new Float64Array(job.ticks);
const pFast = new Uint16Array(job.ticks);
const pSlow = new Uint16Array(job.ticks);
const lifeCode = new Uint8Array(job.ticks);

for (let i = 0; i < job.ticks; i += 1) {
  kernel.step(1);
  const est = kernel.policy.getEstimateForContext(SITE_S6_BIZ, false, false, kernel.tick);
  tick[i] = kernel.tick;
  pFast[i] = est.pFastPermille;
  pSlow[i] = est.pSlowPermille;
  lifeCode[i] = est.lifeClass === 'FAST' ? 1 : est.lifeClass === 'SLOW' ? 3 : est.lifeClass === 'NORMAL' ? 2 : 0;
}

parentPort!.postMessage({
  groupId: job.groupId,
  seed: job.seed,
  tick,
  pFast,
  pSlow,
  lifeCode,
}, [tick.buffer, pFast.buffer, pSlow.buffer, lifeCode.buffer]);
