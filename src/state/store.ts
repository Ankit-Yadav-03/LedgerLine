import { join } from 'node:path';
import { FileDurableRunStore, type JsonObject } from '@future-agi/omega-core';

// Run-level durable state lives in Omega's FileDurableRunStore (Technical_spec.md section 7).
// Only the worker process mutates it. Per-item state is in state/checkpoints.ts, in the same
// runs/checkpoints/ directory but under item-id subfolders, so the two cannot collide.

export const CREW_AGENT_ID = 'ledgerline-crew';
const WINDOW_EXPIRY_MS = 18 * 3600_000;

export type RunState = {
  runnerCursor: number; // index of the next test file the Runner will process
  runnerPassComplete: boolean;
  claimedTonight: number; // nightly cap counter; survives restart
  capLoggedFor: string; // window key for which nightly_cap_reached was already logged
  dryRunDone: string[]; // items the dry run already processed (dry run changes no item status)
  tick: number;
};

const INITIAL_STATE: RunState = {
  runnerCursor: 0,
  runnerPassComplete: false,
  claimedTonight: 0,
  capLoggedFor: '',
  dryRunDone: [],
  tick: 0,
};

export type RunHandle = {
  /** The run id doubles as the nightly window key. */
  id: string;
  startedAt: string;
  resumed: boolean;
  state(): RunState;
  patch(p: Partial<RunState>): Promise<RunState>;
  checkpoint(reason: string): Promise<void>;
  finish(reason: string): Promise<void>;
};

export async function openRun(
  runsDir: string,
  opts: { now?: () => Date } = {},
): Promise<RunHandle> {
  const now = opts.now ?? (() => new Date());
  const store = new FileDurableRunStore(join(runsDir, 'checkpoints', '_run.json'));
  const running = (await store.list('running'))
    .filter((r) => r.agent.id === CREW_AGENT_ID)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  let record = running.at(-1);
  let resumed = false;

  if (record !== undefined && now().getTime() - Date.parse(record.createdAt) > WINDOW_EXPIRY_MS) {
    await store.update(record.id, { status: 'succeeded', endedAt: now().toISOString() });
    await store.checkpoint(record.id, { status: 'succeeded', reason: 'window expired; starting a new nightly window' });
    record = undefined;
  }
  if (record === undefined) {
    const created = await store.create({
      agent: {
        id: CREW_AGENT_ID,
        name: 'Ledgerline crew',
        instructions: 'Deterministic overnight crew. No model calls; Omega is used here as the durable run store.',
        model: 'none',
      },
      input: { input: 'ledgerline nightly window' },
      status: 'running',
      metadata: INITIAL_STATE as unknown as JsonObject,
    });
    record = await store.update(created.id, { status: 'running', startedAt: now().toISOString() });
  } else {
    resumed = true;
  }

  const id = record.id;
  let state: RunState = { ...INITIAL_STATE, ...(record.metadata as unknown as Partial<RunState>) };

  return {
    id,
    startedAt: record.startedAt ?? record.createdAt,
    resumed,
    state: () => state,
    patch: async (p) => {
      state = { ...state, ...p };
      await store.update(id, { metadata: state as unknown as JsonObject });
      return state;
    },
    checkpoint: async (reason) => {
      await store.checkpoint(id, { status: 'running', reason, metadata: state as unknown as JsonObject });
    },
    finish: async (reason) => {
      await store.update(id, { status: 'succeeded', endedAt: now().toISOString() });
      await store.checkpoint(id, { status: 'succeeded', reason });
    },
  };
}
