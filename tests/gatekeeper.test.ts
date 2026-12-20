import { appendFile, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decidePhase, verifyDryRun, verifyItem, withGithubBackoff, type GatekeeperDeps } from '../src/agents/gatekeeper.ts';
import { runFixer, type FixerDeps } from '../src/agents/fixer.ts';
import { GithubError, createGit, type GithubClient } from '../src/integrations/github.ts';
import type { QualityGateResult, SonarIssue } from '../src/integrations/sonarqube.ts';
import type { RunTestsOptions, TestOutcome } from '../src/integrations/testRunner.ts';
import type { Checkpoint, WorkItem } from '../src/types.ts';
import { workItemId } from '../src/util/hash.ts';
import { fakeTirion, flakyItem, initGit, makeSandbox, seedItem, sh, type Sandbox } from './helpers.ts';

let sbx: Sandbox;
afterEach(() => sbx && rm(sbx.dir, { recursive: true, force: true }));

const TEST_SRC = `import { it, expect } from 'vitest';\nit('rolls dice', () => { expect(Math.random() < 2).toBe(true); });\n`;

async function setup(env: Record<string, string> = {}) {
  sbx = await makeSandbox({ 'tests/a.test.ts': TEST_SRC }, env);
  await initGit(sbx.repo);
  const origin = join(sbx.dir, 'origin.git');
  await sh(sbx.dir, 'git', ['init', '-q', '--bare', origin]);
  await sh(sbx.repo, 'git', ['remote', 'add', 'origin', origin]);
  await sh(sbx.repo, 'git', ['push', '-q', 'origin', 'main']);
  return origin;
}

function fakeGithub(hooks: { openPr?: () => void; addLabel?: () => void } = {}) {
  const log: string[] = [];
  const prs = new Map<number, { number: number; url: string; head: string; open: boolean; labels: Set<string> }>();
  const client: GithubClient = {
    findPrByHead: async (b) => { const p = [...prs.values()].find((x) => x.head === b && x.open); return p ? { number: p.number, url: p.url } : undefined; },
    openPr: async (a) => { const n = prs.size + 1; const p = { number: n, url: `https://gh.test/pr/${n}`, head: a.head, open: true, labels: new Set<string>() }; prs.set(n, p); log.push(`open:${a.head}`); hooks.openPr?.(); return { number: n, url: p.url }; },
    getLabels: async (n) => [...(prs.get(n)?.labels ?? [])],
    addLabel: async (n, l) => { hooks.addLabel?.(); prs.get(n)?.labels.add(l); log.push(`label:${l}`); },
    closePr: async (n) => { const p = prs.get(n); if (p) p.open = false; log.push(`close:${n}`); },
  };
  return { client, log, prs };
}

const OK_GATE: QualityGateResult = { status: 'OK', conditions: [] };
function fakeSonar(o: { gates?: QualityGateResult[]; main?: SonarIssue[]; pr?: SonarIssue[] } = {}) {
  const gates = [...(o.gates ?? [])];
  return {
    getQualityGate: async () => gates.shift() ?? OK_GATE,
    listTestFileIssues: async (_k: string, q: { pullRequest?: number } = {}) => (q.pullRequest === undefined ? o.main ?? [] : o.pr ?? []),
  };
}

const passed = (file: string, fullName: string): TestOutcome => ({ file, fullName, status: 'passed', failureMessages: [] });
const failed = (file: string, fullName: string, m = 'boom'): TestOutcome => ({ file, fullName, status: 'failed', failureMessages: [m] });
type Handler = (o: RunTestsOptions, targetedCall: number) => TestOutcome[] | 'throw';
function makeExec(handler: Handler = (o) => [passed(o.file ?? '', o.testName ?? 'x')]) {
  let targeted = 0;
  const calls: RunTestsOptions[] = [];
  const exec: GatekeeperDeps['exec'] = async (o) => {
    calls.push(o);
    const r = handler(o, o.testName !== undefined ? ++targeted : targeted);
    if (r === 'throw') throw new Error('SIGKILL');
    return { outcomes: r, exitCode: 0, timedOut: false };
  };
  return { exec, calls, targetedCalls: () => calls.filter((c) => c.testName !== undefined).length };
}

const gctx = () => ({ cfg: sbx.cfg, ledger: sbx.ctx.ledger, cps: sbx.ctx.cps });
function wire(over: Partial<GatekeeperDeps> & { github: GithubClient }, tirion: ReturnType<typeof fakeTirion>) {
  const gdeps: GatekeeperDeps = {
    git: createGit(sbx.repo),
    sonar: fakeSonar(),
    exec: makeExec().exec,
    readWorking: async (p) => readFile(join(sbx.repo, p), 'utf8').catch(() => null),
    ...over,
  };
  const fdeps: FixerDeps = {
    callTirion: tirion.fn as FixerDeps['callTirion'],
    git: createGit(sbx.repo),
    onReady: (id) => verifyItem(gctx(), gdeps, id),
    onDryRunVerify: (id) => verifyDryRun(gctx(), gdeps, id),
  };
  return { gdeps, fdeps };
}
const actions = async () => (await sbx.ctx.ledger.entries()).map((e) => e.action);
const status = async (id: string) => (await sbx.ctx.cps.latest(id))?.data.status;
const remoteBranches = async (origin: string) => (await sh(sbx.repo, 'git', ['ls-remote', '--heads', origin])).split('\n').filter(Boolean).map((l) => l.split('refs/heads/')[1]);
const ratchetRows = async () => (await readFile(join(sbx.runs, 'ratchet.jsonl'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { metric: string; before: number; after: number; verdict: string; action: string });
const quality = (): WorkItem => ({ id: workItemId('owner/sample', 'tests/a.test.ts', 'K1'), type: 'quality_issue', file: 'tests/a.test.ts', sonarIssueKey: 'K1', sonarRuleKey: 'typescript:S1764', sonarSeverity: 'MAJOR', sonarMessage: 'identical operands', status: 'detected', attempts: 0, onAllowlist: true });
const targetIssue = (): SonarIssue => ({ key: 'K1', rule: 'typescript:S1764', severity: 'MAJOR', component: 'proj:tests/a.test.ts', message: 'identical operands' });

describe('decidePhase (resume logic)', () => {
  const cp = (status: WorkItem['status'], step: Checkpoint['step'], stepIndex: number | undefined, meta: Checkpoint['meta'] = {}, type: WorkItem['type'] = 'flaky_test'): Checkpoint =>
    ({ workItemId: 'i', step, ...(stepIndex !== undefined ? { stepIndex } : {}), meta, ts: '', data: { ...flakyItem('f', 't'), type, status } });
  it.each([
    [cp('fixing', 'commit', undefined, { commitSha: 'a' }), 'diff'],
    [cp('fixing', 'gate_check', undefined, {}), 'idle'],
    [cp('verifying', 'verify_run', 0, { verifyFailures: 0 }), 'runs'],
    [cp('verifying', 'verify_run', 9, { verifyFailures: 0 }), 'runs'],
    [cp('verifying', 'verify_run', 10, { verifyFailures: 0 }), 'pr'],
    [cp('verifying', 'verify_run', 10, { verifyFailures: 1 }), 'verify_failed'],
    [cp('verifying', 'verify_run', 0, { verifyFailures: 0 }, 'quality_issue'), 'pr'],
    [cp('verifying', 'gate_check', undefined, { prNumber: 3 }), 'gate'],
    [cp('verifying', 'gate_check', undefined, { prNumber: 3, gateStatus: 'OK' }), 'ratchet'],
    [cp('verifying', 'ratchet', undefined, { prNumber: 3 }), 'label'],
    [cp('stabilised', 'terminal', undefined), 'idle'],
  ] as const)('%#', (c, expected) => expect(decidePhase(c as Checkpoint, 10)).toBe(expected));
});

describe('Gatekeeper: happy path (flaky_test)', () => {
  it('diff check, 10 verification runs, push + PR, SonarQube gate, dual ratchet, THEN label; each step checkpointed and ledgered', async () => {
    const origin = await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const gh = fakeGithub();
    const ex = makeExec();
    const t = fakeTirion();
    const { fdeps } = wire({ github: gh.client, exec: ex.exec }, t);
    await runFixer(sbx.ctx, fdeps);

    const cp = (await sbx.ctx.cps.latest(item.id))!;
    expect(cp.data).toMatchObject({ status: 'stabilised', attempts: 1, prUrl: 'https://gh.test/pr/1' });
    const files = await readdir(join(sbx.runs, 'checkpoints', item.id));
    for (const f of ['0005-verify-0.json', '0006-verify-1.json', '0015-verify-10.json']) expect(files).toContain(f);
    expect(files.at(-1)).toMatch(/-terminal\.json$/);

    expect(await actions()).toEqual(['detected', 'claim', 'tirion_call', 'commit', 'diff_check_pass', ...Array(10).fill('verify_run'), 'pr_opened', 'sonar_gate_ok', 'ratchet_held', 'gate_pass']);
    expect(ex.targetedCalls()).toBe(10);
    expect(ex.calls.filter((c) => c.testName === undefined)).toHaveLength(1);
    const branch = `ledgerline/flaky_test/${item.id}`;
    expect(gh.log).toEqual([`open:${branch}`, 'label:gate-green']);
    expect(await remoteBranches(origin)).toContain(branch);
    expect(await ratchetRows()).toMatchObject([{ metric: 'flaky_count', before: 1, after: 0, verdict: 'held' }, { metric: 'sonar_issue_count', before: 0, after: 0, verdict: 'held' }]);
    expect(await sh(sbx.repo, 'git', ['branch', '--show-current'])).toBe('main');
    expect(await sbx.ctx.ledger.verify()).toMatchObject({ ok: true });
  });
});

describe('Gatekeeper: anti-suppression comes first', () => {
  it.each([
    ['skips the test', (s: string) => s.replace("it('rolls", "it.skip('rolls"), 'suppressor_added'],
    ['removes the assertion', (s: string) => s.replace(/expect\(.*\);/, ''), 'assertions_reduced'],
  ])('Fixer that %s is rejected before any test run, push or PR', async (_n, mutate, kind) => {
    const origin = await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const gh = fakeGithub();
    const ex = makeExec();
    const t = fakeTirion(async (_c, cwd) => { await writeFile(join(cwd, 'tests/a.test.ts'), mutate(TEST_SRC)); });
    await runFixer(sbx.ctx, wire({ github: gh.client, exec: ex.exec }, t).fdeps);
    expect(await status(item.id)).toBe('rejected');
    const e = (await sbx.ctx.ledger.entries()).find((x) => x.action === 'anti_suppression_fail');
    expect((e?.detail.violations as Array<{ kind: string }>)[0]?.kind).toBe(kind);
    expect(ex.calls).toHaveLength(0);
    expect(gh.log).toEqual([]);
    expect(await remoteBranches(origin)).toEqual(['main']);
    expect(await sh(sbx.repo, 'git', ['branch', '--list', 'ledgerline/*'])).toBe('');
    expect(t.prompts).toHaveLength(1); // rejected, not retried
  });
  it('rejects edits outside the target file and its imports, and config edits', async () => {
    await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const t = fakeTirion(async (_c, cwd) => { await appendFile(join(cwd, 'tests/a.test.ts'), '//x'); await writeFile(join(cwd, 'src.ts'), 'x'); await writeFile(join(cwd, 'vitest.config.ts'), 'x'); });
    await runFixer(sbx.ctx, wire({ github: fakeGithub().client }, t).fdeps);
    const v = (await sbx.ctx.ledger.entries()).find((x) => x.action === 'anti_suppression_fail')?.detail.violations as Array<{ kind: string }>;
    expect(v.map((x) => x.kind).sort()).toEqual(['forbidden_file', 'out_of_scope']);
    expect(await status(item.id)).toBe('rejected');
  });
});

describe('Gatekeeper: gate rejects, Fixer recovers (headline demo beat)', () => {
  it('verification failure on attempt 1 -> gate_fail -> retry with the reason -> attempt 2 passes', async () => {
    const origin = await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const gh = fakeGithub();
    const ex = makeExec((o, n) => (n === 4 ? [failed(o.file ?? '', o.testName ?? '', 'expected 3 to be 2')] : [passed(o.file ?? '', o.testName ?? 'x')]));
    const t = fakeTirion(async (n, cwd) => { await appendFile(join(cwd, 'tests/a.test.ts'), `\n// fix ${n}\n`); });
    await runFixer(sbx.ctx, wire({ github: gh.client, exec: ex.exec }, t).fdeps);

    const a = await actions();
    const iFail = a.indexOf('gate_fail');
    const iRetry = a.indexOf('retry');
    const iTirion2 = a.indexOf('tirion_call', iFail);
    expect(iFail).toBeGreaterThan(-1);
    expect(iRetry).toBe(iFail + 1);
    expect(iTirion2).toBeGreaterThan(iRetry);
    expect(a.at(-1)).toBe('gate_pass');
    const fail = (await sbx.ctx.ledger.entries())[iFail]!;
    expect(fail.detail).toMatchObject({ attempt: 1, stage: 'verification' });
    expect(String(fail.detail.reason)).toContain('1/10 verification runs failed');
    expect(String(fail.detail.reason)).toContain('expected 3 to be 2');
    expect(t.prompts[1]).toContain('1/10 verification runs failed');
    expect(a.filter((x) => x === 'verify_run')).toHaveLength(20); // all 10 runs happen even after a failure
    expect(await status(item.id)).toBe('stabilised');
    expect((await sbx.ctx.cps.latest(item.id))?.data.attempts).toBe(2);
    expect(gh.log).toEqual([`open:ledgerline/flaky_test/${item.id}-attempt-2`, 'label:gate-green']); // attempt 1 never reached a PR
    expect(await remoteBranches(origin)).not.toContain(`ledgerline/flaky_test/${item.id}`);
    expect(await sh(sbx.repo, 'git', ['branch', '--list', `ledgerline/flaky_test/${item.id}`])).toBe('');
  });

  it('SonarQube gate ERROR on attempt 1: PR closed, remote branch deleted, retried, attempt 2 labelled', async () => {
    const origin = await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const gh = fakeGithub();
    const sonar = fakeSonar({ gates: [{ status: 'ERROR', conditions: [{ metric: 'new_violations', actual: '2', status: 'ERROR' }] }, OK_GATE] });
    const t = fakeTirion(async (n, cwd) => { await appendFile(join(cwd, 'tests/a.test.ts'), `\n// fix ${n}\n`); });
    await runFixer(sbx.ctx, wire({ github: gh.client, sonar }, t).fdeps);
    expect(gh.log).toEqual([`open:ledgerline/flaky_test/${item.id}`, 'close:1', `open:ledgerline/flaky_test/${item.id}-attempt-2`, 'label:gate-green']);
    expect(await remoteBranches(origin)).toEqual([`ledgerline/flaky_test/${item.id}-attempt-2`, 'main']);
    const fail = (await sbx.ctx.ledger.entries()).find((e) => e.action === 'gate_fail')!;
    expect(fail.detail).toMatchObject({ stage: 'sonar_gate' });
    expect(String(fail.detail.reason)).toContain('new_violations=2');
    expect(await status(item.id)).toBe('stabilised');
  });

  it('two failed attempts -> queued_for_human, never silently unresolved', async () => {
    await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const ex = makeExec((o, n) => (n === 1 || n === 11 ? [failed(o.file ?? '', o.testName ?? '')] : [passed(o.file ?? '', o.testName ?? 'x')]));
    const t = fakeTirion(async (n, cwd) => { await appendFile(join(cwd, 'tests/a.test.ts'), `\n// fix ${n}\n`); });
    const gh = fakeGithub();
    await runFixer(sbx.ctx, wire({ github: gh.client, exec: ex.exec }, t).fdeps);
    expect(await status(item.id)).toBe('queued_for_human');
    expect(t.prompts).toHaveLength(2);
    const a = await actions();
    expect(a.slice(-2)).toEqual(['gate_fail', 'queued_for_human']);
    expect(gh.log).toEqual([]);
  });

  it('analysis_timeout -> queued_for_human (no retry), PR closed', async () => {
    await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const gh = fakeGithub();
    const t = fakeTirion();
    await runFixer(sbx.ctx, wire({ github: gh.client, sonar: fakeSonar({ gates: [{ status: 'ERROR', conditions: [], reason: 'analysis_timeout' }] }) }, t).fdeps);
    expect(await status(item.id)).toBe('queued_for_human');
    expect(await actions()).toContain('analysis_timeout');
    expect(t.prompts).toHaveLength(1);
    expect(gh.log).toEqual([`open:ledgerline/flaky_test/${item.id}`, 'close:1']);
  });
});

describe('Gatekeeper: quality_issue loop (SonarQube as a work-item source)', () => {
  it('resolves end to end: no per-test runs, issue confirmed gone, sonar ratchet 1 -> 0, labelled', async () => {
    await setup();
    const item = await seedItem(sbx, quality());
    const gh = fakeGithub();
    const ex = makeExec();
    const t = fakeTirion();
    await runFixer(sbx.ctx, wire({ github: gh.client, exec: ex.exec, sonar: fakeSonar({ main: [targetIssue()], pr: [] }) }, t).fdeps);
    expect(await status(item.id)).toBe('stabilised');
    expect(t.prompts[0]).toContain('typescript:S1764');
    expect(ex.targetedCalls()).toBe(0);
    expect(await actions()).toEqual(['detected', 'claim', 'tirion_call', 'commit', 'diff_check_pass', 'pr_opened', 'sonar_gate_ok', 'ratchet_held', 'gate_pass']);
    expect(await ratchetRows()).toMatchObject([{ metric: 'flaky_count', before: 0, after: 0 }, { metric: 'sonar_issue_count', before: 1, after: 0, verdict: 'held' }]);
    expect(gh.log.at(-1)).toBe('label:gate-green');
  });
  it('gate OK but SonarQube still reports the target issue -> not accepted, retried', async () => {
    await setup();
    const item = await seedItem(sbx, quality());
    const gh = fakeGithub();
    let prCalls = 0;
    const sonar = { getQualityGate: async () => OK_GATE, listTestFileIssues: async (_k: string, q: { pullRequest?: number } = {}) => (q.pullRequest === undefined ? [targetIssue()] : ++prCalls === 1 ? [targetIssue()] : []) };
    const t = fakeTirion(async (n, cwd) => { await appendFile(join(cwd, 'tests/a.test.ts'), `\n// fix ${n}\n`); });
    await runFixer(sbx.ctx, wire({ github: gh.client, sonar }, t).fdeps);
    const fail = (await sbx.ctx.ledger.entries()).find((e) => e.action === 'gate_fail')!;
    expect(fail.detail).toMatchObject({ stage: 'issue_not_resolved', attempt: 1 });
    expect(await status(item.id)).toBe('stabilised');
  });
});

describe('Gatekeeper: dual ratchet', () => {
  it('sonar_issue_count rising reverts the branch, closes the PR, records the regression, never labels', async () => {
    const origin = await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const gh = fakeGithub();
    const newIssue: SonarIssue = { key: 'N1', rule: 'typescript:S1', severity: 'MINOR', component: 'proj:tests/a.test.ts', message: 'new smell' };
    await runFixer(sbx.ctx, wire({ github: gh.client, sonar: fakeSonar({ main: [], pr: [newIssue] }) }, fakeTirion()).fdeps);
    expect(await status(item.id)).toBe('rejected');
    const e = (await sbx.ctx.ledger.entries()).find((x) => x.action === 'ratchet_regressed')!;
    expect(e.detail.metrics).toEqual(['sonar_issue_count']);
    expect(await ratchetRows()).toMatchObject([{ metric: 'flaky_count', verdict: 'held' }, { metric: 'sonar_issue_count', before: 0, after: 1, verdict: 'regressed', action: 'revert' }]);
    expect(gh.log).toEqual([`open:ledgerline/flaky_test/${item.id}`, 'close:1']);
    expect(await remoteBranches(origin)).toEqual(['main']);
  });
  it('flaky_count rising (the fix breaks other tests) reverts too', async () => {
    await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const ex = makeExec((o) => (o.testName === undefined ? [failed(o.file ?? '', 'other one'), failed(o.file ?? '', 'other two')] : [passed(o.file ?? '', o.testName)]));
    const gh = fakeGithub();
    await runFixer(sbx.ctx, wire({ github: gh.client, exec: ex.exec }, fakeTirion()).fdeps);
    expect(await status(item.id)).toBe('rejected');
    expect((await sbx.ctx.ledger.entries()).find((x) => x.action === 'ratchet_regressed')?.detail.metrics).toEqual(['flaky_count']);
    expect(gh.log).not.toContain('label:gate-green');
  });
  it('a known open flaky item failing in the whole-file run is not counted as collateral damage', async () => {
    await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    await seedItem(sbx, flakyItem('tests/a.test.ts', 'another known flake', { onAllowlist: false }));
    const ex = makeExec((o) => (o.testName === undefined ? [failed(o.file ?? '', 'another known flake')] : [passed(o.file ?? '', o.testName)]));
    await runFixer(sbx.ctx, wire({ github: fakeGithub().client, exec: ex.exec }, fakeTirion()).fdeps);
    expect(await status(item.id)).toBe('stabilised');
    expect(await ratchetRows()).toMatchObject([{ metric: 'flaky_count', before: 2, after: 1, verdict: 'held' }, { metric: 'sonar_issue_count', verdict: 'held' }]);
  });
});

describe('Gatekeeper: crash resume (kill points)', () => {
  it('killed mid-verification at run 7: resume continues at run 7, no Tirion call, no repeated run, one PR', async () => {
    await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const gh = fakeGithub();
    const t = fakeTirion();
    const first = makeExec((o, n) => (n === 7 ? 'throw' : [passed(o.file ?? '', o.testName ?? 'x')]));
    await expect(runFixer(sbx.ctx, wire({ github: gh.client, exec: first.exec }, t).fdeps)).rejects.toThrow('SIGKILL');
    expect((await sbx.ctx.cps.latest(item.id))?.stepIndex).toBe(6);
    expect(gh.log).toEqual([]);

    const second = makeExec();
    await runFixer(sbx.ctx, wire({ github: gh.client, exec: second.exec }, t).fdeps);
    expect(second.targetedCalls()).toBe(4); // runs 7..10 only
    expect(t.prompts).toHaveLength(1);
    const runs = (await sbx.ctx.ledger.entries()).filter((e) => e.action === 'verify_run').map((e) => e.detail.run);
    expect(runs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect((await actions()).filter((a) => a === 'tirion_call')).toHaveLength(1);
    expect(gh.prs.size).toBe(1);
    expect(await status(item.id)).toBe('stabilised');
  });
  it('killed after the PR was created but before its checkpoint: resume reuses the PR (one PR, not two)', async () => {
    await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    let kill = true;
    const gh = fakeGithub({ openPr: () => { if (kill) { kill = false; throw new Error('SIGKILL'); } } });
    const t = fakeTirion();
    await expect(runFixer(sbx.ctx, wire({ github: gh.client }, t).fdeps)).rejects.toThrow('SIGKILL');
    await runFixer(sbx.ctx, wire({ github: gh.client }, t).fdeps);
    expect(gh.prs.size).toBe(1);
    expect(await status(item.id)).toBe('stabilised');
  });
  it('killed while labelling: resume labels exactly once and does not redo verification', async () => {
    await setup();
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    let kill = true;
    const gh = fakeGithub({ addLabel: () => { if (kill) { kill = false; throw new Error('SIGKILL'); } } });
    const t = fakeTirion();
    const first = makeExec();
    await expect(runFixer(sbx.ctx, wire({ github: gh.client, exec: first.exec }, t).fdeps)).rejects.toThrow('SIGKILL');
    const second = makeExec();
    await runFixer(sbx.ctx, wire({ github: gh.client, exec: second.exec }, t).fdeps);
    expect(second.calls).toHaveLength(0);
    expect(gh.log.filter((l) => l.startsWith('label:'))).toHaveLength(1);
    expect(await status(item.id)).toBe('stabilised');
    expect(await ratchetRows()).toHaveLength(2);
  });
});

describe('Gatekeeper: dry run', () => {
  it('verifies the uncommitted change and logs dry_run_gate entries; no checkpoint, push, PR or SonarQube call', async () => {
    const origin = await setup({ DRY_RUN: 'true' });
    const item = await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const gh = fakeGithub();
    const ex = makeExec();
    const t = fakeTirion();
    await runFixer(sbx.ctx, wire({ github: gh.client, exec: ex.exec }, t).fdeps);
    const gates = (await sbx.ctx.ledger.entries()).filter((e) => e.action === 'dry_run_gate').map((e) => e.detail);
    expect(gates).toMatchObject([{ stage: 'anti_suppression', ok: true }, { stage: 'verification', passes: 10, of: 10, ok: true }]);
    expect((await sbx.ctx.cps.latest(item.id))?.step).toBe('detect');
    expect(gh.log).toEqual([]);
    expect(await remoteBranches(origin)).toEqual(['main']);
  });
  it('flags a suppressing dry-run diff and skips verification', async () => {
    await setup({ DRY_RUN: 'true' });
    await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const ex = makeExec();
    const t = fakeTirion(async (_c, cwd) => { await writeFile(join(cwd, 'tests/a.test.ts'), TEST_SRC.replace("it('", "it.skip('")); });
    await runFixer(sbx.ctx, wire({ github: fakeGithub().client, exec: ex.exec }, t).fdeps);
    const gates = (await sbx.ctx.ledger.entries()).filter((e) => e.action === 'dry_run_gate');
    expect(gates).toHaveLength(1);
    expect(gates[0]?.detail).toMatchObject({ ok: false });
    expect(ex.calls).toHaveLength(0);
  });
});

describe('Gatekeeper independence and safety, enforced on the source tree', () => {
  const srcRoot = resolve(process.cwd(), 'src');
  async function graph(entry: string, seen = new Set<string>()): Promise<Set<string>> {
    if (seen.has(entry)) return seen;
    seen.add(entry);
    const text = await readFile(entry, 'utf8');
    for (const m of text.matchAll(/from\s+'(\.[^']+)'/g)) await graph(resolve(dirname(entry), m[1] as string), seen);
    return seen;
  }
  it('the Gatekeeper has no import path to Tirion or the Fixer', async () => {
    const g = [...(await graph(join(srcRoot, 'agents/gatekeeper.ts')))].map((p) => p.replace(`${srcRoot}/`, ''));
    expect(g).toContain('integrations/testRunner.ts'); // sanity: the walk works
    expect(g).not.toContain('integrations/tirion.ts');
    expect(g).not.toContain('agents/fixer.ts');
    expect(await readFile(join(srcRoot, 'agents/gatekeeper.ts'), 'utf8')).not.toMatch(/callTirion/);
  });
  it('nothing under src/ can merge a PR', async () => {
    const all = (await readdir(srcRoot, { recursive: true })).filter((f) => f.endsWith('.ts'));
    for (const f of all) {
      expect(await readFile(join(srcRoot, f), 'utf8'), f).not.toMatch(/\/merge\b|auto_?merge|\.merge\(|'merge'|"merge"/i);
    }
  });
});

describe('withGithubBackoff', () => {
  it('retries rate-limit style errors with Retry-After or backoff, then gives up', async () => {
    const sleeps: number[] = [];
    let n = 0;
    expect(await withGithubBackoff(async () => { if (++n < 3) throw new GithubError(429, 'x', n === 1 ? '2' : null); return 'ok'; }, async (ms) => void sleeps.push(ms))).toBe('ok');
    expect(sleeps).toEqual([2000, 4000]);
    await expect(withGithubBackoff(async () => { throw new GithubError(403, 'x', null); }, async () => {})).rejects.toBeInstanceOf(GithubError);
    await expect(withGithubBackoff(async () => { throw new GithubError(404, 'x', null); }, async () => {})).rejects.toThrow('x');
  });
});
