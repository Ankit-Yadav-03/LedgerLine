import type { SpendEntry } from '../types.ts';
import { appendJsonl, withFileLock } from '../util/jsonl.ts';

/** Append-only spend ledger. Tokens and wall-clock only: no dollar figures (Technical_spec.md 3.3). */
export function createSpendLedger(path: string) {
  return {
    record: (entry: SpendEntry) => withFileLock(path, () => appendJsonl(path, entry)),
  };
}
export type SpendLedger = ReturnType<typeof createSpendLedger>;
