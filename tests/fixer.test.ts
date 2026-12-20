import { readdir, readFile, rm, writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HARD_CONSTRAINTS, MissingConstraintsError, buildFixerPrompt, nextFixerStep, runFixer, type FixerDeps } from '../src/agents/fixer.ts';
import { createGit } from '../src/integrations/github.ts';
import type { Checkpoint, WorkItem } from '../src/types.ts';
import { fakeTirion, flakyItem, initGit, makeSandbox, seedItem, sh, type Sandbox } from './helpers.ts';

let sbx: Sandbox;
afterEach(() => rm(sbx.dir, { recursive: true, force: true }));

const TEST_SRC = `import { it, expect } from 'vitest';\nit('rolls dice', () => { expect(Math.random() < 2).toBe(true); });\n`;
const setup = async (env: Record<string, string> = {}) => {
  sbx = await makeSandbox({ 'tests/a.test.ts': TEST_SRC }, env);
  await initGit(sbx.repo);
  return sbx;
};
const deps = (tirion: ReturnType<typeof fakeTirion>, over: Partial<FixerDeps> = {}): FixerDeps => ({
  callTirion: tirion.fn as FixerDeps['callTirion'],
  git: createGit(sbx.repo),
  onReady: async () => {},
  onDryRunVerify: async () => {},
  ...over,
});
const actions = async () => (await sbx.ctx.ledger.entries()).map((e) => e.action);
const branches = async () => (await sh(sbx.repo, 'git', ['branch', '--list', 'ledgerline/*'])).split('\n').map((s) => s.replace('*', '').trim()).filter(Boolean);

describe('buildFixerPrompt / hard constraints', () => {
  it.each(['flaky_test', 'quality_issue'] as const)('the shipped %s prompt contains every hard-constraint line verbatim', async (type) => {
    await setup();
    const item: WorkItem = type === 'flaky_test' ? flakyItem('tests/a.test.ts', 'rolls dice') : { id: 'x'.repeat(40), type, file: 'tests/a.test.ts', sonarRuleKey: 'typescript:S1764', sonarSeverity: 'MAJOR', sonarMessage: 'identical operands', status: 'detected', attempts: 0, onAllowlist: true };
    const prompt = await buildFixerPrompt(sbx.cfg.promptsDir, item);
    for (const line of HARD_CONSTRAINTS[type]) expect(prompt).toContain(line);
    expect(prompt).not.toMatch(/\{\{/);
    expect(prompt).toContain(type === 'flaky_test' ? 'rolls dice' : 'identical operands');
  });
  it('adds the rejection reason on a later attempt', async () => {
    await setup();
    const p = await buildFixerPrompt(sbx.cfg.promptsDir, flakyItem('tests/a.test.ts', 't', { attempts: 1 }), '1/10 still flaky');
    expect(p).toContain('Attempt 1 was rejected: 1/10 still flaky');
  });
  it('refuses, and never calls Tirion, when a template lacks the constraints', async () => {
    await setup();
    const bad = await mkdtemp(join(tmpdir(), 'ledgerline-prompts-'));
    await writeFile(join(bad, 'fixer-flaky_test.md'), 'Just fix it please. {{file}}');
    await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const t = fakeTirion();
    await expect(runFixer({ ...sbx.ctx, cfg: { ...sbx.cfg, promptsDir: bad } }, deps(t))).rejects.toBeInstanceOf(MissingConstraintsError);
    expect(t.prompts).toHaveLength(0);
    await rm(bad, { recursive: true });
  });
  it('rejects a template with an unknown placeholder', async () => {
    await setup();
    const bad = await mkdtemp(join(tmpdir(), 'ledgerline-prompts-'));
    await writeFile(join(bad, 'fixer-flaky_test.md'), `{{nope}}\n${HARD_CONSTRAINTS.flaky_test.join('\n')}`);
    await expect(buildFixerPrompt(bad, flakyItem('f', 't'))).rejects.toThrow('unknown placeholder');
    await rm(bad, { recursive: true });
  });
});

describe('nextFixerStep (resume logic)', () => {
  const cp = (status: WorkItem['status'], attempts: number, meta: Checkpoint['meta'] = {}): Checkpoint => ({ workItemId: 'i', step: 'claim', ts: '', meta, data: { ...flakyItem('f', 't'), status, attempts } });
  it.each([
    ['detected', 0, {}, 'none'],
    ['claimed', 0, {}, 'attempt'],
    ['fixing', 1, { tirionOutcome: 'changed' }, 'commit'],
    ['fixing', 1, { tirionOutcome: 'changed', commitSha: 'abc' }, 'handoff'],
    ['fixing', 1, { tirionOutcome: 'error' }, 'attempt'],
    ['fixing', 2, { tirionOutcome: 'no_change' }, 'exhausted'],
    ['fixing', 1, { failureReason: 'gate failed' }, 'attempt'], // Gatekeeper-requested retry
    ['verifying', 1, { commitSha: 'abc' }, 'handoff'],
    ['stabilised', 1, {}, 'done'],
    ['queued_for_human', 0, {}, 'done'],
  ] as const)('%s attempts=%i %j -> %s', (status, attempts, meta, expected) => {
    expect(nextFixerStep(cp(status, attempts, meta as Checkpoint['meta']))).toBe(expected);
  });
});

describe('Fixer', () => {
  it('claims, calls Tirion once with the constraints prompt, commits on the per-item branch, checkpoints each step, hands off', async () => {
    await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const t = fakeTirion();
    const onReady = vi.fn(async () => {});
    await runFixer(sbx.ctx, deps(t, { onReady }));
    expect(t.prompts).toHaveLength(1);
    for (const line of HARD_CONSTRAINTS.flaky_test) expect(t.prompts[0]).toContain(line);
    const branch = `ledgerline/flaky_test/${item.id}`;
    expect(await branches()).toEqual([branch]);
    expect(await sh(sbx.repo, 'git', ['log', '-1', '--format=%s', branch])).toBe(`ledgerline: flaky_test ${item.id}`);
    expect(await sh(sbx.repo, 'git', ['rev-list', '--count', `main..${branch}`])).toBe('1');
    expect((await readdir(join(sbx.runs, 'checkpoints', item.id))).sort()).toEqual(['0001-detect.json', '0002-claim.json', '0003-tirion.json', '0004-commit.json']);
    const latest = await sbx.ctx.cps.latest(item.id);
    expect(latest).toMatchObject({ step: 'commit', data: { status: 'fixing', attempts: 1, branch }, meta: { tirionOutcome: 'changed', commitSha: await sh(sbx.repo, 'git', ['rev-parse', branch]) } });
    expect(await actions()).toEqual(['detected', 'claim', 'tirion_call', 'commit']);
    expect(onReady).toHaveBeenCalledWith(item.id);
    expect(sbx.ctx.run.state().claimedTonight).toBe(1);
    expect((await readFile(join(sbx.runs, 'spend.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(1);
    expect(await sbx.ctx.ledger.verify()).toMatchObject({ ok: true });
  });

  it('enforces the nightly cap across passes, logs it once, and leaves the rest detected', async () => {
    await setup({ MAX_FIXES_PER_NIGHT: '2' });
    const items = await Promise.all(['t1', 't2', 't3'].map((n) => seedItem(sbx, flakyItem('tests/a.test.ts', n))));
    const t = fakeTirion(async (n, cwd) => { await writeFile(join(cwd, `tests/f${n}.txt`), 'x'); });
    await runFixer(sbx.ctx, deps(t));
    await runFixer(sbx.ctx, deps(t));
    expect(t.prompts).toHaveLength(2);
    expect((await actions()).filter((a) => a === 'nightly_cap_reached')).toHaveLength(1);
    const statuses = await Promise.all(items.map(async (i) => (await sbx.ctx.cps.latest(i.id))?.data.status));
    expect(statuses.filter((s) => s === 'detected')).toHaveLength(1);
    expect(sbx.ctx.run.state().claimedTonight).toBe(2);
  });

  it('never claims items that are not on the allowlist', async () => {
    await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'mystery', { onAllowlist: false }));
    const t = fakeTirion();
    await runFixer(sbx.ctx, deps(t));
    expect(t.prompts).toHaveLength(0);
    expect((await sbx.ctx.cps.latest(item.id))?.data.status).toBe('detected'); // seedItem bypasses the Runner, which would have parked it; the Fixer must still refuse
  });

  it('Tirion replying UNSTABLE: no commit, no branch left, status unresolved, fixer_declined', async () => {
    await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const t = fakeTirion(async () => ({ stdout: 'I tried.\nUNSTABLE\n' }));
    await runFixer(sbx.ctx, deps(t));
    expect((await sbx.ctx.cps.latest(item.id))?.data.status).toBe('unresolved');
    expect(await actions()).toEqual(['detected', 'claim', 'tirion_call', 'fixer_declined']);
    expect(await branches()).toEqual([]);
    expect(await sh(sbx.repo, 'git', ['status', '--porcelain'])).toBe('');
    expect(await sh(sbx.repo, 'git', ['rev-list', '--count', 'main'])).toBe('1');
  });

  it('UNSTABLE together with edits still discards the edits (spec: "make no changes")', async () => {
    await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const t = fakeTirion(async (_n, cwd) => { await writeFile(join(cwd, 'tests/a.test.ts'), 'sneaky'); return { stdout: 'UNSTABLE' }; });
    await runFixer(sbx.ctx, deps(t));
    expect((await sbx.ctx.cps.latest(item.id))?.data.status).toBe('unresolved');
    expect(await readFile(join(sbx.repo, 'tests/a.test.ts'), 'utf8')).toBe(TEST_SRC);
  });

  it('no changes twice -> two Tirion calls, the second prompt carries the reason, then queued_for_human', async () => {
    await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const t = fakeTirion(async () => {});
    await runFixer(sbx.ctx, deps(t));
    expect(t.prompts).toHaveLength(2);
    expect(t.prompts[1]).toContain('Attempt 1 was rejected: Tirion made no changes');
    expect((await sbx.ctx.cps.latest(item.id))?.data).toMatchObject({ status: 'queued_for_human', attempts: 2 });
    expect(await actions()).toEqual(['detected', 'claim', 'tirion_call', 'retry', 'tirion_call', 'attempts_exhausted']);
    expect(await branches()).toEqual([]);
  });

  it('a Tirion crash/non-zero exit is an attempt failure, not a thrown error', async () => {
    await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const t = fakeTirion(async (n, cwd) => (n === 1 ? { exitCode: 2 } : (await writeFile(join(cwd, 'tests/x.txt'), 'x'), undefined)));
    await runFixer(sbx.ctx, deps(t));
    expect(t.prompts[1]).toContain('Tirion exited with code 2');
    expect((await sbx.ctx.cps.latest(item.id))?.step).toBe('commit');
    expect(`ledgerline/flaky_test/${item.id}-attempt-2`).toBe(await sh(sbx.repo, 'git', ['branch', '--show-current']));
  });

  it('collapses a Tirion-made commit into exactly one ledgerline commit', async () => {
    await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const t = fakeTirion(async (_n, cwd) => {
      await writeFile(join(cwd, 'tests/a.test.ts'), `${TEST_SRC}// by tirion\n`);
      await sh(cwd, 'git', ['add', '-A']);
      await sh(cwd, 'git', ['-c', 'user.name=Tirion', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'tirion did this']);
    });
    await runFixer(sbx.ctx, deps(t));
    const branch = `ledgerline/flaky_test/${item.id}`;
    expect(await sh(sbx.repo, 'git', ['rev-list', '--count', `main..${branch}`])).toBe('1');
    expect(await sh(sbx.repo, 'git', ['log', '-1', '--format=%s', branch])).toBe(`ledgerline: flaky_test ${item.id}`);
  });

  it('after a Gatekeeper retry request, runs attempt 2 on its own branch with the rejection reason in the prompt', async () => {
    await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const t = fakeTirion(async (n, cwd) => { await writeFile(join(cwd, `tests/f${n}.txt`), 'x'); });
    let calls = 0;
    const onReady = async (id: string) => {
      if (++calls > 1) return;
      const cp = (await sbx.ctx.cps.latest(id))!;
      await sbx.ctx.cps.write({ ...cp.data, status: 'fixing' }, 'verify_run', { meta: { commitSha: undefined, tirionOutcome: undefined, failureReason: '1/10 still flaky' } });
    };
    await runFixer(sbx.ctx, deps(t, { onReady }));
    expect(t.prompts).toHaveLength(2);
    expect(t.prompts[1]).toContain('Attempt 1 was rejected: 1/10 still flaky');
    expect((await branches()).sort()).toEqual([`ledgerline/flaky_test/${item.id}`, `ledgerline/flaky_test/${item.id}-attempt-2`].sort());
    expect((await sbx.ctx.cps.latest(item.id))?.data.attempts).toBe(2);
  });

  describe('crash resume', () => {
    it('killed after Tirion, before commit: resume commits without calling Tirion again', async () => {
      await setup();
      const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
      const t = fakeTirion();
      const real = createGit(sbx.repo);
      let first = true;
      const dying = { ...real, commitAll: async (m: string) => { if (first) { first = false; throw new Error('SIGKILL'); } return real.commitAll(m); } };
      await expect(runFixer(sbx.ctx, deps(t, { git: dying }))).rejects.toThrow('SIGKILL');
      expect((await sbx.ctx.cps.latest(item.id))?.step).toBe('tirion_call');
      await runFixer(sbx.ctx, deps(t));
      expect(t.prompts).toHaveLength(1);
      expect((await actions()).filter((a) => a === 'tirion_call')).toHaveLength(1);
      expect(await sh(sbx.repo, 'git', ['rev-list', '--count', `main..ledgerline/flaky_test/${item.id}`])).toBe('1');
      expect((await sbx.ctx.cps.latest(item.id))?.step).toBe('commit');
    });
    it('killed after git commit, before the commit checkpoint: resume reuses the commit, no duplicate', async () => {
      await setup();
      const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
      const t = fakeTirion();
      const real = createGit(sbx.repo);
      let first = true;
      const dying = { ...real, commitAll: async (m: string) => { const sha = await real.commitAll(m); if (first) { first = false; throw new Error('SIGKILL'); } return sha; } };
      await expect(runFixer(sbx.ctx, deps(t, { git: dying }))).rejects.toThrow('SIGKILL');
      await runFixer(sbx.ctx, deps(t));
      expect(await sh(sbx.repo, 'git', ['rev-list', '--count', `main..ledgerline/flaky_test/${item.id}`])).toBe('1');
      expect(t.prompts).toHaveLength(1);
    });
    it('killed after the claim checkpoint, before Tirion: resume does not re-claim or double-count', async () => {
      await setup();
      const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
      const t = fakeTirion();
      await sbx.ctx.cps.claim(item.id, sbx.ctx.run.id); // the claim checkpoint exists, then "SIGKILL"
      await runFixer(sbx.ctx, deps(t));
      expect(t.prompts).toHaveLength(1);
      expect((await readdir(join(sbx.runs, 'checkpoints', item.id))).filter((f) => f.endsWith('-claim.json'))).toHaveLength(1);
    });
  });

  describe('DRY_RUN', () => {
    it('runs Tirion and verification but creates no branch, commit or status change; logs what it would do; does not repeat', async () => {
      await setup({ DRY_RUN: 'true' });
      const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
      const t = fakeTirion();
      const onDryRunVerify = vi.fn(async () => {});
      const onReady = vi.fn(async () => {});
      await runFixer(sbx.ctx, deps(t, { onDryRunVerify, onReady }));
      expect(t.prompts).toHaveLength(1);
      expect(onDryRunVerify).toHaveBeenCalledWith(item.id);
      expect(onReady).not.toHaveBeenCalled();
      expect(await branches()).toEqual([]);
      expect(await sh(sbx.repo, 'git', ['status', '--porcelain'])).toBe('');
      expect(await sh(sbx.repo, 'git', ['rev-list', '--count', 'main'])).toBe('1');
      expect((await sbx.ctx.cps.latest(item.id))?.step).toBe('detect');
      expect((await sbx.ctx.cps.latest(item.id))?.data.status).toBe('detected');
      expect(await actions()).toEqual(['detected', 'dry_run_tirion', 'dry_run_diff', 'dry_run_complete']);
      const diffEntry = (await sbx.ctx.ledger.entries()).find((e) => e.action === 'dry_run_diff');
      expect(String(diffEntry?.detail.diff)).toContain('// fixed');
      expect(sbx.ctx.run.state()).toMatchObject({ dryRunDone: [item.id], claimedTonight: 1 });
      await runFixer(sbx.ctx, deps(t));
      expect(t.prompts).toHaveLength(1);
    });
  });
});
