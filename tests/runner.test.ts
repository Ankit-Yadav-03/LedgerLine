import { rm } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { classifyFlakyPattern, extractTestSource, listTestFiles, runRunner } from '../src/agents/runner.ts';
import type { runTests, TestOutcome } from '../src/integrations/testRunner.ts';
import { makeSandbox, type Sandbox } from './helpers.ts';

let sbx: Sandbox;
afterEach(() => rm(sbx.dir, { recursive: true, force: true }));

const outcome = (file: string, fullName: string, status: TestOutcome['status'], msg?: string): TestOutcome => ({ file, fullName, status, failureMessages: msg ? [msg] : [] });

/** Scripted executor: per file, a function of the call number (1-based) returning that run's outcomes. */
function scripted(script: Record<string, (call: number) => TestOutcome[]>): { exec: typeof runTests; calls: string[] } {
  const calls: string[] = [];
  const counts: Record<string, number> = {};
  const exec: typeof runTests = async (o) => {
    const f = o.file ?? '';
    calls.push(f);
    counts[f] = (counts[f] ?? 0) + 1;
    return { outcomes: script[f]?.(counts[f] as number) ?? [], exitCode: 0, timedOut: false };
  };
  return { exec, calls };
}

const FILES = {
  'tests/a.test.ts': `describe('x',()=>{\n  it('rolls dice', () => { expect(Math.random() < 0.5).toBe(true); });\n  it('adds', () => { expect(1+1).toBe(2); });\n});`,
  'tests/b.test.ts': `it('b1', () => { expect(1).toBe(1); });`,
  'node_modules/dep/x.test.ts': 'ignored',
  'src/c.ts': 'export {}',
};

describe('listTestFiles', () => {
  it('finds test files, skips node_modules, sorted, posix paths', async () => {
    sbx = await makeSandbox(FILES);
    expect(await listTestFiles(sbx.repo)).toEqual(['tests/a.test.ts', 'tests/b.test.ts']);
  });
});

describe('classifyFlakyPattern / extractTestSource', () => {
  it.each([
    ['uses Math.random()', 'randomness'],
    ['await new Promise(r => setTimeout(r, 5)); expect(elapsed).toBeLessThan(10)', 'timing'],
    ['relies on a shared counter from a previous test', 'order-dependent'],
    ['plain arithmetic', 'unknown'],
  ])('%s -> %s', (text, expected) => expect(classifyFlakyPattern(text)).toBe(expected));
  it('slices out one test so another test\'s Math.random does not taint it', () => {
    const src = FILES['tests/a.test.ts'];
    expect(extractTestSource(src, 'x adds')).toContain("expect(1+1)");
    expect(classifyFlakyPattern(extractTestSource(src, 'x adds'))).toBe('unknown');
    expect(classifyFlakyPattern(extractTestSource(src, 'x rolls dice'))).toBe('randomness');
  });
});

describe('Runner', () => {
  it('detects a test that both passes and fails, with counts, score, deduped messages, allowlist and ledger entry', async () => {
    sbx = await makeSandbox(FILES);
    const { exec, calls } = scripted({
      'tests/a.test.ts': (n) => [
        outcome('tests/a.test.ts', 'x rolls dice', n === 3 || n === 7 ? 'failed' : 'passed', 'expected false to be true'),
        outcome('tests/a.test.ts', 'x adds', 'passed'),
      ],
      'tests/b.test.ts': () => [outcome('tests/b.test.ts', 'b1', 'failed', 'always broken')], // deterministic failure is NOT flaky
    });
    const items = await runRunner(sbx.ctx, { exec });
    expect(calls.filter((f) => f === 'tests/a.test.ts')).toHaveLength(10);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      type: 'flaky_test', file: 'tests/a.test.ts', testName: 'x rolls dice', status: 'detected', attempts: 0,
      runs: { total: 10, passed: 8, failed: 2 }, flakinessScore: 0.2, failureMessages: ['expected false to be true'], onAllowlist: true,
    });
    const stored = await sbx.ctx.cps.latest(items[0]!.id);
    expect(stored?.step).toBe('detect');
    const ledger = await sbx.ctx.ledger.entries();
    expect(ledger.find((e) => e.action === 'detected')).toMatchObject({ agent: 'runner', subject: items[0]!.id, detail: { pattern: 'randomness', runs: { total: 10, passed: 8, failed: 2 } } });
    expect(sbx.ctx.run.state()).toMatchObject({ runnerCursor: 2, runnerPassComplete: true });
    expect(await sbx.ctx.ledger.verify()).toMatchObject({ ok: true });
  });
  it('parks non-allowlisted flakiness as queued_for_human and never makes it claimable', async () => {
    sbx = await makeSandbox({ 'tests/a.test.ts': `it('mystery', () => { expect(foo()).toBe(1); });` });
    const { exec } = scripted({ 'tests/a.test.ts': (n) => [outcome('tests/a.test.ts', 'mystery', n % 2 ? 'passed' : 'failed', 'boom')] });
    const [item] = await runRunner(sbx.ctx, { exec });
    expect(item?.onAllowlist).toBe(false);
    expect((await sbx.ctx.cps.latest(item!.id))?.data.status).toBe('queued_for_human');
    expect(await sbx.ctx.cps.claim(item!.id, 'w')).toBeUndefined();
    expect((await sbx.ctx.ledger.entries()).map((e) => e.action)).toContain('queued_for_human');
  });
  it('is idempotent: a second pass creates nothing and does not overwrite progress', async () => {
    sbx = await makeSandbox(FILES);
    const flaky = (n: number) => [outcome('tests/a.test.ts', 'x rolls dice', n % 2 ? 'passed' : 'failed')];
    const [item] = await runRunner(sbx.ctx, { exec: scripted({ 'tests/a.test.ts': flaky, 'tests/b.test.ts': () => [] }).exec });
    await sbx.ctx.cps.claim(item!.id, sbx.ctx.run.id);
    await sbx.ctx.run.patch({ runnerCursor: 0, runnerPassComplete: false });
    expect(await runRunner(sbx.ctx, { exec: scripted({ 'tests/a.test.ts': flaky, 'tests/b.test.ts': () => [] }).exec })).toEqual([]);
    expect((await sbx.ctx.cps.latest(item!.id))?.data.status).toBe('claimed');
  });
  it('resumes from the persisted cursor instead of re-running finished files', async () => {
    sbx = await makeSandbox(FILES);
    await sbx.ctx.run.patch({ runnerCursor: 1 });
    const { exec, calls } = scripted({ 'tests/b.test.ts': () => [outcome('tests/b.test.ts', 'b1', 'passed')] });
    await runRunner(sbx.ctx, { exec });
    expect(new Set(calls)).toEqual(new Set(['tests/b.test.ts']));
  });
  it('records run_error in the ledger instead of silently skipping a run that produced no results', async () => {
    sbx = await makeSandbox({ 'tests/b.test.ts': 'x' });
    await runRunner(sbx.ctx, { exec: scripted({}).exec });
    const errs = (await sbx.ctx.ledger.entries()).filter((e) => e.action === 'run_error');
    expect(errs).toHaveLength(10);
    expect(errs[0]?.detail).toMatchObject({ error: 'no test results parsed' });
  });
  it('does nothing once the pass is complete for the window', async () => {
    sbx = await makeSandbox(FILES);
    await sbx.ctx.run.patch({ runnerPassComplete: true });
    const { exec, calls } = scripted({});
    expect(await runRunner(sbx.ctx, { exec })).toEqual([]);
    expect(calls).toEqual([]);
  });
});
