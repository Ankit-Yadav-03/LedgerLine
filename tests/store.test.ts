import { rm } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { openRun } from '../src/state/store.ts';
import { makeSandbox, type Sandbox } from './helpers.ts';

let sbx: Sandbox;
afterEach(() => rm(sbx.dir, { recursive: true, force: true }));

describe('Omega-backed run store', () => {
  it('starts a run with initial state', async () => {
    sbx = await makeSandbox();
    expect(sbx.ctx.run.resumed).toBe(false);
    expect(sbx.ctx.run.state()).toMatchObject({ runnerCursor: 0, claimedTonight: 0, runnerPassComplete: false, dryRunDone: [] });
  });
  it('a restarted worker resumes the same run with the cursor and nightly-cap counter intact', async () => {
    sbx = await makeSandbox();
    await sbx.ctx.run.patch({ claimedTonight: 3, runnerCursor: 5, dryRunDone: ['x'] });
    await sbx.ctx.run.checkpoint('tick 1');
    const again = await openRun(sbx.runs); // "restart"
    expect(again.id).toBe(sbx.ctx.run.id);
    expect(again.resumed).toBe(true);
    expect(again.state()).toMatchObject({ claimedTonight: 3, runnerCursor: 5, dryRunDone: ['x'] });
  });
  it('starts a fresh window (counter reset) after finish()', async () => {
    sbx = await makeSandbox();
    await sbx.ctx.run.patch({ claimedTonight: 8 });
    await sbx.ctx.run.finish('done');
    const next = await openRun(sbx.runs);
    expect(next.id).not.toBe(sbx.ctx.run.id);
    expect(next.state().claimedTonight).toBe(0);
  });
  it('expires a stale run older than 18h', async () => {
    sbx = await makeSandbox();
    const later = await openRun(sbx.runs, { now: () => new Date(Date.now() + 19 * 3600_000) });
    expect(later.id).not.toBe(sbx.ctx.run.id);
    expect(later.resumed).toBe(false);
  });
});
