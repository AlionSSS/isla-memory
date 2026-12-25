export const onlineRestartReplayLimit = 4096;
export const onlineRollAfter = 2048;
const minRollAfter = 256;
const reserve = 512;
const startSlackMs = 1000;
const windowMs = 10_000;
const minWindowMs = 3000;
const sampleEveryMs = 500;
const buildSamples = 3;

export function createOnlineRollPolicy() {
  const samples = [];
  const builds = [];
  let latest;

  function observe(stamp, now) {
    if (latest && (stamp.generation !== latest.generation || stamp.sequence < latest.sequence || now < latest.now)) {
      samples.length = 0;
    }
    latest = { ...stamp, now };
    while (samples.length && now - samples[0].now > windowMs) samples.shift();
    if (!samples.length || now - samples.at(-1).now >= sampleEveryMs) samples.push(latest);
  }

  function recordBuild(elapsedMs) {
    if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return;
    if (builds.length === buildSamples) builds.shift();
    builds.push(elapsedMs);
  }

  function plan() {
    const first = samples[0];
    const elapsed = first && latest.now - first.now;
    if (!builds.length || !elapsed || elapsed < minWindowMs) return { rollAfter: onlineRollAfter, mode: 'fixed' };
    const rate = (latest.sequence - first.sequence) / elapsed;
    const buildMs = Math.max(...builds);
    const required = Math.ceil(rate * (buildMs + startSlackMs)) + reserve;
    const headroom = onlineRestartReplayLimit - required;
    return { rollAfter: Math.max(minRollAfter, Math.min(onlineRollAfter, headroom)), mode: 'estimated',
      ratePerSecond: rate * 1000, buildMs, required, restartBudgetAtRisk: headroom < minRollAfter };
  }

  return { observe, recordBuild, plan };
}
