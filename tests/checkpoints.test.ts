import { readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { recordTransition, reconcileLedger } from '../src/state/checkpoints.ts';
import type { WorkItem } from '../src/types.ts';
import { makeSandbox, type Sandbox } from './helpers.ts';

let sbx: Sandbox;
afterEach(() => rm(sbx.dir, { recursive: true, force: true }));
const id = 'a'.repeat(40);
const item = (over: Partial<WorkItem> = {}): WorkItem => ({ id, type: 'flaky_test', file: 't.test.ts', status: 'detected', attempts: 0, onAllowlist: true, ...over });

describe('checkpoint store', () => {
  it('writes numbered files, latest wins, and meta is merged forward', async () => {
    sbx = await makeSandbox();
    const { cps } = sbx.ctx;
    await cps.write(item(), 'detect');
    await cps.write(item({ status: 'claimed' }), 'claim', { meta: { windowKey: 'w1' } });
    await cps.write(item({ status: 'verifying' }), 'verify_run', { stepIndex: 3, meta: { verifyPasses: 3 } });
    expect((await readdir(join(sbx.runs, 'checkpoints', id))).sort()).toEqual(['0001-detect.json', '0002-claim.json', '0003-verify-3.json']);
    const latest = await cps.latest(id);
    expect(latest).toMatchObject({ step: 'verify_run', stepIndex: 3, data: { status: 'verifying', lastCheckpoint: '0003-verify-3.json' }, meta: { windowKey: 'w1', verifyPasses: 3 } });
  });
  it('claim is compare-and-set: exactly one of two concurrent claims wins', async () => {
    sbx = await makeSandbox();
    await sbx.ctx.cps.write(item(), 'detect');
    const results = await Promise.all([sbx.ctx.cps.claim(id, 'w1'), sbx.ctx.cps.claim(id, 'w1')]);
    expect(results.filter((r) => r !== undefined)).toHaveLength(1);
    expect((await sbx.ctx.cps.latest(id))?.data.status).toBe('claimed');
    expect(await sbx.ctx.cps.claim(id, 'w1')).toBeUndefined();
  });
  it('does not claim an item that is not detected', async () => {
    sbx = await makeSandbox();
    await sbx.ctx.cps.write(item({ status: 'queued_for_human' }), 'terminal');
    expect(await sbx.ctx.cps.claim(id, 'w1')).toBeUndefined();
  });
  it('counts claims per window', async () => {
    sbx = await makeSandbox();
    for (const c of ['b', 'c', 'd']) await sbx.ctx.cps.write(item({ id: c.repeat(40) }), 'detect');
    await sbx.ctx.cps.claim('b'.repeat(40), 'w1');
    await sbx.ctx.cps.claim('c'.repeat(40), 'w1');
    await sbx.ctx.cps.claim('d'.repeat(40), 'w2');
    expect(await sbx.ctx.cps.claimedInWindow('w1')).toBe(2);
    expect(await sbx.ctx.cps.claimedInWindow('w2')).toBe(1);
  });
  it('ignores half-written temp files left by a killed writer', async () => {
    sbx = await makeSandbox();
    await sbx.ctx.cps.write(item(), 'detect');
    await writeFile(join(sbx.runs, 'checkpoints', id, '.tmp-999-2'), '{"trunc', 'utf8');
    expect((await sbx.ctx.cps.latest(id))?.step).toBe('detect');
    await sbx.ctx.cps.write(item({ status: 'claimed' }), 'claim');
    expect((await sbx.ctx.cps.latest(id))?.step).toBe('claim');
  });
});

describe('recordTransition / reconcileLedger', () => {
  it('links every ledger entry to its checkpoint file', async () => {
    sbx = await makeSandbox();
    const cp = await recordTransition(sbx.ctx, 'fixer', item(), 'detect', {}, 'detected', { x: 1 });
    const [e] = await sbx.ctx.ledger.entries();
    expect(e?.detail).toMatchObject({ x: 1, checkpoint: cp.data.lastCheckpoint });
    expect(await reconcileLedger(sbx.ctx, id, 'fixer')).toBe(false);
  });
  it('repairs a ledger entry lost to a crash between checkpoint and ledger writes', async () => {
    sbx = await makeSandbox();
    await sbx.ctx.cps.write(item(), 'detect'); // checkpoint written, process "killed" before the ledger append
    expect(await reconcileLedger(sbx.ctx, id, 'runner')).toBe(true);
    expect(await reconcileLedger(sbx.ctx, id, 'runner')).toBe(false); // idempotent
    const entries = await sbx.ctx.ledger.entries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ action: 'ledger_repair', subject: id, detail: { checkpoint: '0001-detect.json' } });
  });
});
