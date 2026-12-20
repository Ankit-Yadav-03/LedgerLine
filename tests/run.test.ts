import { appendFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GithubError } from '../src/integrations/github.ts';
import { createCrew, recoverOnStart, runTick, type CrewOverrides } from '../src/omega/run.ts';
import { runWindow } from '../src/omega/schedule.ts';
import { recordTransition } from '../src/state/checkpoints.ts';
import { openRun } from '../src/state/store.ts';
import { fakeTirion, flakyItem, initGit, makeSandbox, seedItem, type Sandbox } from './helpers.ts';

let sbx: Sandbox;
afterEach(() => sbx && rm(sbx.dir, { recursive: true, force: true }));

const actions = async () => (await sbx.ctx.ledger.entries()).map((e) => `${e.agent}:${e.action}`);

describe('recoverOnStart', () => {
  it('does nothing for a brand-new run', async () => {
    sbx = await makeSandbox();
    await recoverOnStart(sbx.ctx);
    expect(await sbx.ctx.ledger.entries()).toEqual([]);
  });

  it('after a kill: repairs the torn ledger tail and a lost ledger entry, restores the nightly-cap counter, logs resumed with the next verify run', async () => {
    sbx = await makeSandbox();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    await sbx.ctx.cps.claim(item.id, sbx.ctx.run.id); // claim checkpoint on disk, counter patch never happened
    await sbx.ctx.cps.write({ ...item, status: 'verifying', attempts: 1 }, 'verify_run', { stepIndex: 6, meta: { commitSha: 'abc', verifyPasses: 6, verifyFailures: 0 } }); // checkpoint written, ledger entry lost
    await appendFile(join(sbx.runs, 'ledger.jsonl'), '{"seq":9,"ts":"20'); // torn by SIGKILL mid-append

    const restarted = { ...sbx.ctx, run: await openRun(sbx.runs) };
    expect(restarted.run.resumed).toBe(true);
    expect(restarted.run.state().claimedTonight).toBe(0);
    await recoverOnStart(restarted);

    expect(restarted.run.state().claimedTonight).toBe(1); // restored, not reset to 0
    const entries = await sbx.ctx.ledger.entries();
    expect(entries.map((e) => `${e.agent}:${e.action}`)).toEqual(['runner:detected', 'gatekeeper:ledger_repair', 'runner:resumed', 'gatekeeper:resumed']);
    expect(entries[2]?.detail).toMatchObject({ claimedTonight: 1, droppedBytes: 17, inFlight: 1 });
    expect(entries[3]).toMatchObject({ subject: item.id, detail: { lastStep: 'verify_run', nextVerifyRun: 7, claimedTonight: 1 } });
    expect(await sbx.ctx.ledger.verify()).toMatchObject({ ok: true });
  });
});

describe('runTick', () => {
  async function crewWith(o: CrewOverrides = {}) {
    sbx = await makeSandbox({ 'tests/a.test.ts': `import { it, expect } from 'vitest';\nit('x', () => { expect(1 === 1).toBe(true); });\n` });
    await initGit(sbx.repo);
    const t = fakeTirion();
    const gatekeeperCalls: string[] = [];
    const sonar = { listTestFileIssues: async () => [{ key: 'K1', rule: 'typescript:S1764', severity: 'MAJOR', component: 'proj:tests/a.test.ts', message: 'identical operands' }] };
    const crew = await createCrew(sbx.cfg, {
      callTirion: t.fn as never,
      sonar,
      exec: async () => ({ outcomes: [{ file: 'tests/a.test.ts', fullName: 'x', status: 'passed', failureMessages: [] }], exitCode: 0, timedOut: false }),
      gatekeeper: async (_m, id) => { gatekeeperCalls.push(id); },
      ...o,
    });
    return { crew, gatekeeperCalls, t };
  }

  it('runs the crew in order: detect (Runner, IssueCollector), claim, Tirion, commit, then the Gatekeeper; counts the tick', async () => {
    const { crew, gatekeeperCalls, t } = await crewWith();
    await runTick(crew);
    expect(await actions()).toEqual(['runner:scan_complete', 'issueCollector:detected', 'issueCollector:scan_complete', 'fixer:claim', 'fixer:tirion_call', 'fixer:commit']);
    expect(t.prompts).toHaveLength(1);
    expect(gatekeeperCalls).toHaveLength(1);
    expect(crew.ctx.run.state()).toMatchObject({ tick: 1, claimedTonight: 1, runnerPassComplete: true });
  });

  it('a GitHub rate limit from the Gatekeeper stops the run (propagates)', async () => {
    const { crew } = await crewWith({ gatekeeper: async () => { throw new GithubError(429, 'limited', null); } });
    await expect(runTick(crew)).rejects.toBeInstanceOf(GithubError);
  });

  it('any other item failure is logged as item_error and the tick still completes', async () => {
    const { crew } = await crewWith({ gatekeeper: async () => { throw new Error('gatekeeper exploded'); } });
    await runTick(crew);
    const e = (await sbx.ctx.ledger.entries()).find((x) => x.action === 'item_error');
    expect(e?.detail).toEqual({ error: 'gatekeeper exploded' });
    expect(crew.ctx.run.state().tick).toBe(1);
  });

  it('a failing stage (SonarQube down) is logged as tick_error with the stage named; the rest of the tick runs', async () => {
    const { crew } = await crewWith({ sonar: { listTestFileIssues: async () => { throw new Error('sonar down'); } } });
    await runTick(crew);
    const e = (await sbx.ctx.ledger.entries()).find((x) => x.action === 'tick_error');
    expect(e).toMatchObject({ agent: 'issueCollector', detail: { stage: 'issueCollector', error: 'sonar down' } });
    expect(crew.ctx.run.state().tick).toBe(1);
  });

  it('the second tick does not redo the Runner pass, re-detect, or re-claim', async () => {
    const { crew, t } = await crewWith();
    await runTick(crew);
    const before = (await actions()).length;
    await runTick(crew);
    expect(t.prompts).toHaveLength(1);
    expect((await actions()).slice(before)).toEqual(['issueCollector:scan_complete']);
    expect(crew.ctx.run.state().tick).toBe(2);
  });
});

describe('runWindow', () => {
  function clock() {
    let t = 0;
    const log: string[] = [];
    return { log, now: () => t, advance: (ms: number) => (t += ms), sleep: async (ms: number) => { log.push(`sleep ${ms / 60000}m`); t += ms; } };
  }
  it('ticks immediately and every 20 minutes, never at or after the deadline', async () => {
    const c = clock();
    const at: number[] = [];
    const { ticks } = await runWindow({ tickMinutes: 20, deadline: 60 * 60_000, now: c.now, sleep: c.sleep, tick: async () => { at.push(c.now() / 60000); } });
    expect(at).toEqual([0, 20, 40]);
    expect(ticks).toBe(3);
  });
  it('a tick that overruns its slot is followed immediately by the next', async () => {
    const c = clock();
    const at: number[] = [];
    await runWindow({ tickMinutes: 20, deadline: 90 * 60_000, now: c.now, sleep: c.sleep, tick: async () => { at.push(c.now() / 60000); if (at.length === 1) c.advance(30 * 60_000); } });
    expect(at).toEqual([0, 30, 50, 70]);
  });
  it('a resumed run past its deadline does no ticks', async () => {
    const c = clock();
    c.advance(100);
    expect((await runWindow({ tickMinutes: 20, deadline: 50, now: c.now, sleep: c.sleep, tick: async () => { throw new Error('no'); } })).ticks).toBe(0);
  });
});
