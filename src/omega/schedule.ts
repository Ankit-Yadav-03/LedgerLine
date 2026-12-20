/**
 * Window scheduler: one tick immediately, then one every `tickMinutes`, until `deadline`.
 * A tick that overruns its slot is followed immediately by the next one; no tick starts at or after the deadline.
 * (Omega's own scheduler is built around LLM agent runs; this crew is deterministic, so the cadence lives here and
 * the durable state lives in Omega's FileDurableRunStore, see state/store.ts.)
 */
export async function runWindow(opts: {
  tickMinutes: number;
  deadline: number; // epoch ms
  tick: () => Promise<void>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ ticks: number }> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const interval = opts.tickMinutes * 60_000;
  let ticks = 0;
  while (now() < opts.deadline) {
    const startedAt = now();
    await opts.tick();
    ticks++;
    const wake = Math.min(startedAt + interval, opts.deadline);
    if (wake > now()) await sleep(wake - now());
  }
  return { ticks };
}
