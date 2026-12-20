import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRatchetLedger, evaluateRatchet, openFlakyCount } from '../src/ledger/ratchet.ts';
import { flakyItem, makeSandbox, seedItem, type Sandbox } from './helpers.ts';

let sbx: Sandbox;
afterEach(() => sbx && rm(sbx.dir, { recursive: true, force: true }));

describe('ratchet', () => {
  it('holds when the count falls or stays, regresses only when it rises', () => {
    expect(evaluateRatchet('flaky_count', 5, 4, 'i', 't')).toEqual({ ts: 't', metric: 'flaky_count', before: 5, after: 4, verdict: 'held', action: 'none', workItemId: 'i' });
    expect(evaluateRatchet('flaky_count', 5, 5, 'i').verdict).toBe('held');
    expect(evaluateRatchet('sonar_issue_count', 5, 6, 'i')).toMatchObject({ verdict: 'regressed', action: 'revert' });
  });
  it('recordOnce does not duplicate an identical entry after crash-resume', async () => {
    sbx = await makeSandbox();
    const l = createRatchetLedger(join(sbx.runs, 'ratchet.jsonl'));
    const e = [evaluateRatchet('flaky_count', 2, 1, 'i'), evaluateRatchet('sonar_issue_count', 0, 0, 'i')];
    await l.recordOnce(e);
    await l.recordOnce(e);
    expect((await readFile(join(sbx.runs, 'ratchet.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(2);
  });
  it('openFlakyCount counts every flaky item that is not stabilised', async () => {
    sbx = await makeSandbox();
    await seedItem(sbx, flakyItem('f', 'a'));
    await seedItem(sbx, flakyItem('f', 'b'));
    const c = flakyItem('f', 'c');
    await sbx.ctx.cps.write({ ...c, status: 'stabilised' }, 'terminal');
    const d = flakyItem('f', 'd');
    await sbx.ctx.cps.write({ ...d, status: 'queued_for_human' }, 'terminal');
    expect(await openFlakyCount(sbx.ctx.cps)).toBe(3);
  });
});
