import { mkdir, open, readdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { DecisionLedger } from '../ledger/decisionLedger.ts';
import type { Checkpoint, CheckpointMeta, CheckpointStep, LedgerAgent, WorkItem } from '../types.ts';
import { withFileLock } from '../util/jsonl.ts';

/**
 * Per-item checkpoints: runs/checkpoints/<workItemId>/<seq>-<label>.json. Latest (highest seq) wins.
 * Plain files on purpose, so the crash test can be inspected by hand (architecture.md section 7).
 */
export function createCheckpointStore(runsDir: string, now: () => Date = () => new Date()) {
  const root = join(runsDir, 'checkpoints');
  const lockTarget = join(root, '.store');
  const itemDir = (id: string) => join(root, id);

  const label = (step: CheckpointStep, stepIndex?: number) =>
    step === 'tirion_call' ? 'tirion' : step === 'verify_run' ? `verify-${stepIndex ?? 0}` : step;

  async function files(dir: string): Promise<Array<{ seq: number; name: string }>> {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    return names
      .filter((n) => /^\d{4,}-.+\.json$/.test(n))
      .map((n) => ({ seq: Number.parseInt(n, 10), name: n }))
      .sort((a, b) => a.seq - b.seq);
  }

  async function readLatest(id: string): Promise<Checkpoint | undefined> {
    const last = (await files(itemDir(id))).at(-1);
    if (last === undefined) return undefined;
    return JSON.parse(await readFile(join(itemDir(id), last.name), 'utf8')) as Checkpoint;
  }

  async function writeLocked(
    item: WorkItem,
    step: CheckpointStep,
    extra: { stepIndex?: number; meta?: CheckpointMeta },
  ): Promise<Checkpoint> {
    const dir = itemDir(item.id);
    await mkdir(dir, { recursive: true });
    const existing = await files(dir);
    const prev = existing.at(-1);
    const prevMeta = prev === undefined ? undefined : (JSON.parse(await readFile(join(dir, prev.name), 'utf8')) as Checkpoint).meta;
    const seq = (prev?.seq ?? 0) + 1;
    const name = `${String(seq).padStart(4, '0')}-${label(step, extra.stepIndex)}.json`;
    const cp: Checkpoint = {
      workItemId: item.id,
      step,
      data: { ...item, lastCheckpoint: name },
      ...(extra.stepIndex !== undefined ? { stepIndex: extra.stepIndex } : {}),
      meta: { ...prevMeta, ...extra.meta },
      ts: now().toISOString(),
    };
    const tmp = join(dir, `.tmp-${process.pid}-${seq}`);
    const fh = await open(tmp, 'w');
    try {
      await fh.write(`${JSON.stringify(cp, null, 2)}\n`);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, join(dir, name)); // atomic: a reader sees the whole file or none of it
    return cp;
  }

  return {
    latest: readLatest,

    write: (item: WorkItem, step: CheckpointStep, extra: { stepIndex?: number; meta?: CheckpointMeta } = {}) =>
      withFileLock(lockTarget, () => writeLocked(item, step, extra)),

    /** Compare-and-set detected -> claimed. Returns undefined if the item is no longer `detected`. */
    claim: (id: string, windowKey: string): Promise<Checkpoint | undefined> =>
      withFileLock(lockTarget, async () => {
        const cur = await readLatest(id);
        if (cur === undefined || cur.data.status !== 'detected') return undefined;
        return writeLocked({ ...cur.data, status: 'claimed' }, 'claim', { meta: { windowKey } });
      }),

    /** Latest checkpoint of every item. */
    listLatest: async (): Promise<Checkpoint[]> => {
      let dirs: string[];
      try {
        dirs = await readdir(root);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw e;
      }
      const out: Checkpoint[] = [];
      for (const d of dirs.filter((n) => /^[0-9a-f]{40}$/.test(n)).sort()) {
        const cp = await readLatest(d);
        if (cp !== undefined) out.push(cp);
      }
      return out;
    },

    /** How many items were claimed in this window. Used to reconcile the persisted nightly-cap counter. */
    claimedInWindow: async (windowKey: string): Promise<number> => {
      let dirs: string[];
      try {
        dirs = await readdir(root);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0;
        throw e;
      }
      let n = 0;
      for (const d of dirs.filter((x) => /^[0-9a-f]{40}$/.test(x))) {
        const claim = (await files(itemDir(d))).find((f) => f.name.endsWith('-claim.json'));
        if (claim === undefined) continue;
        const cp = JSON.parse(await readFile(join(itemDir(d), claim.name), 'utf8')) as Checkpoint;
        if (cp.meta?.windowKey === windowKey) n++;
      }
      return n;
    },
  };
}

export type CheckpointStore = ReturnType<typeof createCheckpointStore>;

/**
 * The only way an agent changes an item's state. Order matters: checkpoint first (so a side effect
 * that already happened is never repeated after a crash), then the ledger entry, which carries the
 * checkpoint's filename so reconcileLedger() can find a ledger entry lost to a crash in between.
 */
export async function recordTransition(
  deps: { cps: CheckpointStore; ledger: DecisionLedger },
  agent: LedgerAgent,
  item: WorkItem,
  step: CheckpointStep,
  extra: { stepIndex?: number; meta?: CheckpointMeta },
  action: string,
  detail: Record<string, unknown> = {},
): Promise<Checkpoint> {
  const cp = await deps.cps.write(item, step, extra);
  await deps.ledger.append({ agent, action, subject: item.id, detail: { ...detail, checkpoint: cp.data.lastCheckpoint ?? '' } });
  return cp;
}

/**
 * On resume: if the newest checkpoint of an item has no ledger entry (crash between the two writes),
 * say so in the ledger instead of leaving a silent gap. Returns true if a repair entry was written.
 */
export async function reconcileLedger(
  deps: { cps: CheckpointStore; ledger: DecisionLedger },
  workItemId: string,
  agent: LedgerAgent,
): Promise<boolean> {
  const cp = await deps.cps.latest(workItemId);
  if (cp === undefined) return false;
  const name = cp.data.lastCheckpoint ?? '';
  const entries = await deps.ledger.entries();
  if (entries.some((e) => e.subject === workItemId && e.detail.checkpoint === name)) return false;
  await deps.ledger.append({
    agent,
    action: 'ledger_repair',
    subject: workItemId,
    detail: { checkpoint: name, step: cp.step, status: cp.data.status, note: 'ledger entry for this checkpoint was lost to a crash' },
  });
  return true;
}
