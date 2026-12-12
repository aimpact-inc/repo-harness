import { expect } from 'bun:test';

// Measure per-call synchronous CPU time on POSIX (ignoring OS preemption under parallel CI jobs)
// and wall time on Windows (where GetProcessTimes ticks at 15.6 ms and CI runs sequentially).
export function measureSyncCallMs(fn: () => void, minSampleMs = 4): number {
  const wallStart = performance.now();
  if (process.platform === 'win32') {
    let calls = 0;
    do {
      fn();
      calls += 1;
    } while (performance.now() - wallStart < minSampleMs);
    return (performance.now() - wallStart) / calls;
  }
  const cpuStart = process.cpuUsage();
  let calls = 0;
  let cpuMs = 0;
  do {
    fn();
    calls += 1;
    const delta = process.cpuUsage(cpuStart);
    cpuMs = (delta.user + delta.system) / 1000;
  } while (cpuMs < minSampleMs && performance.now() - wallStart < 200);
  return (cpuMs > 0 ? cpuMs : performance.now() - wallStart) / calls;
}

// Compare 4x vs 1x input cost (~4x linear vs ~16x quadratic) while keeping the large input at the
// original 64-240 KiB size (below JSC's >=384 KiB regex mode-switch cliff). Two small warm-ups let
// JSC tier up before sampling; alternating pairs and min-sampling cancel transient spikes.
export function assertLinearRedactionScaling(label: string, runSmall: () => void, runLarge: () => void): void {
  runSmall();
  runSmall();
  const start = performance.now();
  let fastestSmall = Infinity;
  let fastestLarge = Infinity;
  let ratio = Infinity;
  for (
    let pair = 1;
    pair <= 2
      || (pair <= 3 && performance.now() - start < 3000)
      || (ratio >= 8 && performance.now() - start < 3000);
    pair += 1
  ) {
    if (pair % 2 === 1) {
      fastestSmall = Math.min(fastestSmall, measureSyncCallMs(runSmall));
      fastestLarge = Math.min(fastestLarge, measureSyncCallMs(runLarge));
    } else {
      fastestLarge = Math.min(fastestLarge, measureSyncCallMs(runLarge));
      fastestSmall = Math.min(fastestSmall, measureSyncCallMs(runSmall));
    }
    ratio = fastestLarge / fastestSmall;
  }
  expect(ratio, `${label} (small=${fastestSmall.toFixed(2)}ms, large=${fastestLarge.toFixed(2)}ms)`).toBeLessThan(8);
}
