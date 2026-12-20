import type { RatchetEntry } from '../types.ts';
import { appendJsonl, readJsonlLines, withFileLock } from '../util/jsonl.ts';
import type { CheckpointStore } from '../state/checkpoints.ts';

/** Held iff the open count did not rise. A regression reverts the branch (PRD section 6). */
export function evaluateRatchet(
  metric: RatchetEntry['metric'],
  before: number,
  after: number,
  workItemId: string,
  ts: string = new Date().toISOString(),
): RatchetEntry {
  const regressed = after > before;
  return { ts, metric, before, after, verdict: regressed ? 'regressed' : 'held', action: regressed ? 'revert' : 'none', workItemId };
}

/** Flaky tests not yet stabilised. Parked, unresolved and rejected items are still open. */
export async function openFlakyCount(cps: CheckpointStore): Promise<number> {
  return (await cps.listLatest()).filter((c) => c.data.type === 'flaky_test' && c.data.status !== 'stabilised').length;
}

export function createRatchetLedger(path: string) {
  return {
    /** Idempotent across crash-resume: an identical (item, metric, before, after) entry is not written twice. */
    recordOnce: (entries: RatchetEntry[]) =>
      withFileLock(path, async () => {
        const existing = (await readJsonlLines(path)).lines.map((l) => JSON.parse(l) as RatchetEntry);
        for (const e of entries) {
          const dup = existing.some((x) => x.workItemId === e.workItemId && x.metric === e.metric && x.before === e.before && x.after === e.after);
          if (!dup) await appendJsonl(path, e);
        }
      }),
  };
}
