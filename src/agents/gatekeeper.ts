// Gatekeeper (Technical_spec.md 4.4): an independent agent. It runs as its own OS process
// (`node src/agents/gatekeeper.ts verify <itemId>`), reads and writes state only through checkpoints and
// ledgers, has no model context, and has NO import path to src/integrations/tirion.ts or src/agents/fixer.ts
// (tests/gatekeeper.test.ts enforces that). Its repo powers are the narrow `GatekeeperGit` subset below.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, type Config } from '../config.ts';
import { createGit, createGithubClient, GithubError, type Git, type GithubClient } from '../integrations/github.ts';
import { componentToPath, createSonarClient, type SonarClient, type SonarIssue } from '../integrations/sonarqube.ts';
import { runTests } from '../integrations/testRunner.ts';
import { createDecisionLedger, type DecisionLedger } from '../ledger/decisionLedger.ts';
import { createRatchetLedger, evaluateRatchet, openFlakyCount } from '../ledger/ratchet.ts';
import { createSpendLedger } from '../ledger/spendLedger.ts';
import { createCheckpointStore, recordTransition, type CheckpointStore } from '../state/checkpoints.ts';
import { MAX_ATTEMPTS, type Checkpoint, type CheckpointMeta, type WorkItem } from '../types.ts';
import { checkAntiSuppression, type ChangedFile, type Violation } from '../util/diff.ts';

export type GatekeeperCtx = { cfg: Config; ledger: DecisionLedger; cps: CheckpointStore };

/** The only repo operations the Gatekeeper has: read, run, push its own branch, delete its own branch. No commit, no merge, no Tirion. */
export type GatekeeperGit = Pick<
  Git,
  'checkout' | 'checkoutBase' | 'deleteBranch' | 'showFile' | 'changedFiles' | 'push' | 'deleteRemoteBranch' | 'workingChangedFiles'
>;

export type GatekeeperDeps = {
  git: GatekeeperGit;
  github: GithubClient;
  sonar: Pick<SonarClient, 'getQualityGate' | 'listTestFileIssues'>;
  exec: typeof runTests;
  readWorking: (relPath: string) => Promise<string | null>;
  sleep?: (ms: number) => Promise<void>;
};

const PER_RUN_TIMEOUT_MS = 120_000;
export const GATE_LABEL = 'gate-green';

export async function withGithubBackoff<T>(
  fn: () => Promise<T>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  delays: number[] = [1000, 4000, 16000],
): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof GithubError) || ![403, 429, 502, 503].includes(e.status) || i >= delays.length) throw e;
      const wait = e.retryAfter !== null && Number.isFinite(Number(e.retryAfter)) ? Number(e.retryAfter) * 1000 : (delays[i] as number);
      await sleep(Math.min(wait, 60_000));
    }
  }
}

type Phase = 'diff' | 'runs' | 'verify_failed' | 'pr' | 'gate' | 'ratchet' | 'label' | 'idle';

/** Which phase an item is in, from its latest checkpoint alone. Pure: this is the Gatekeeper's resume logic. */
export function decidePhase(cp: Checkpoint, verificationRuns: number): Phase {
  const { status } = cp.data;
  const meta = cp.meta ?? {};
  if (status === 'fixing') return meta.commitSha !== undefined ? 'diff' : 'idle';
  if (status !== 'verifying') return 'idle';
  if (cp.step === 'verify_run') {
    const need = cp.data.type === 'flaky_test' ? verificationRuns : 0;
    if ((cp.stepIndex ?? 0) < need) return 'runs';
    return (meta.verifyFailures ?? 0) > 0 ? 'verify_failed' : 'pr';
  }
  if (cp.step === 'gate_check') return meta.gateStatus === 'OK' ? 'ratchet' : 'gate';
  if (cp.step === 'ratchet') return 'label';
  return 'idle';
}

async function collectChanges(deps: GatekeeperDeps, item: WorkItem, base: string, head: string | null): Promise<{ files: ChangedFile[]; targetSource: string }> {
  const paths = head === null ? await deps.git.workingChangedFiles() : await deps.git.changedFiles(base, head);
  const files: ChangedFile[] = [];
  for (const path of paths) {
    files.push({
      path,
      before: await deps.git.showFile(head === null ? 'HEAD' : base, path),
      after: head === null ? await deps.readWorking(path) : await deps.git.showFile(head, path),
    });
  }
  const targetSource = (await deps.git.showFile(head === null ? 'HEAD' : base, item.file)) ?? '';
  return { files, targetSource };
}

const violationSummary = (v: Violation[]) => v.map((x) => `${x.kind} in ${x.file} (${x.detail})`).join('; ');

async function targetRunPassed(deps: GatekeeperDeps, ctx: GatekeeperCtx, item: WorkItem): Promise<{ passed: boolean; message: string }> {
  const r = await deps.exec({ cwd: ctx.cfg.repoPath, command: ctx.cfg.testCommand, file: item.file, testName: item.testName, timeoutMs: PER_RUN_TIMEOUT_MS });
  const mine = r.outcomes.filter((o) => o.fullName === item.testName);
  if (mine.length === 0) return { passed: false, message: r.error ?? 'target test not found in results' };
  const failed = mine.find((o) => o.status === 'failed');
  if (failed !== undefined) return { passed: false, message: failed.failureMessages[0] ?? 'failed' };
  return { passed: mine.some((o) => o.status === 'passed'), message: '' };
}

async function failAttempt(ctx: GatekeeperCtx, deps: GatekeeperDeps, cp: Checkpoint, stage: string, reason: string): Promise<void> {
  const item = cp.data;
  const branch = item.branch ?? '';
  const prNumber = cp.meta?.prNumber;
  await deps.git.checkoutBase(ctx.cfg.baseBranch);
  if (prNumber !== undefined) {
    await withGithubBackoff(() => deps.github.closePr(prNumber), deps.sleep);
    await deps.git.deleteRemoteBranch(branch);
  }
  await deps.git.deleteBranch(branch);
  if (item.attempts < MAX_ATTEMPTS) {
    await recordTransition(ctx, 'gatekeeper', { ...item, status: 'fixing', prUrl: undefined }, 'gate_check', {
      meta: { commitSha: undefined, tirionOutcome: undefined, prNumber: undefined, gateStatus: undefined, verifyPasses: undefined, verifyFailures: undefined, lastFailureMessage: undefined, failureReason: reason },
    }, 'gate_fail', { attempt: item.attempts, stage, reason });
    await ctx.ledger.append({ agent: 'gatekeeper', action: 'retry', subject: item.id, detail: { reason, nextAttempt: item.attempts + 1 } });
  } else {
    await recordTransition(ctx, 'gatekeeper', { ...item, status: 'queued_for_human' }, 'terminal', { meta: { failureReason: reason } }, 'gate_fail', { attempt: item.attempts, stage, reason, final: true });
    await ctx.ledger.append({ agent: 'gatekeeper', action: 'queued_for_human', subject: item.id, detail: { reason: 'attempts_exhausted', last: reason } });
  }
}

/** Revert the branch (and PR) and end the item in a terminal state. */
async function revertAndEnd(ctx: GatekeeperCtx, deps: GatekeeperDeps, cp: Checkpoint, status: 'rejected' | 'queued_for_human', action: string, detail: Record<string, unknown>): Promise<void> {
  const item = cp.data;
  await deps.git.checkoutBase(ctx.cfg.baseBranch);
  const prNumber = cp.meta?.prNumber;
  if (prNumber !== undefined) {
    await withGithubBackoff(() => deps.github.closePr(prNumber), deps.sleep);
    await deps.git.deleteRemoteBranch(item.branch ?? '');
  }
  await deps.git.deleteBranch(item.branch ?? '');
  await recordTransition(ctx, 'gatekeeper', { ...item, status }, 'terminal', { meta: { failureReason: String(detail.reason ?? action) } }, action, { attempt: item.attempts, ...detail });
}

async function phaseDiff(ctx: GatekeeperCtx, deps: GatekeeperDeps, cp: Checkpoint): Promise<void> {
  const item = cp.data;
  const meta = cp.meta as CheckpointMeta;
  const { files, targetSource } = await collectChanges(deps, item, meta.baseSha ?? '', meta.commitSha ?? '');
  const violations = checkAntiSuppression({ targetFile: item.file, targetSource, files });
  if (violations.length > 0) {
    await revertAndEnd(ctx, deps, cp, 'rejected', 'anti_suppression_fail', { reason: violationSummary(violations), violations });
    return;
  }
  const flakyBefore = await openFlakyCount(ctx.cps);
  const sonarBefore = (await deps.sonar.listTestFileIssues(ctx.cfg.sonar.projectKey)).length;
  await recordTransition(ctx, 'gatekeeper', { ...item, status: 'verifying' }, 'verify_run', { stepIndex: 0, meta: { verifyPasses: 0, verifyFailures: 0, flakyBefore, sonarBefore } }, 'diff_check_pass', { attempt: item.attempts, files: files.map((f) => f.path) });
}

async function phaseRuns(ctx: GatekeeperCtx, deps: GatekeeperDeps, cp: Checkpoint): Promise<void> {
  const item = cp.data;
  const meta = cp.meta as CheckpointMeta;
  const idx = (cp.stepIndex ?? 0) + 1;
  await deps.git.checkout(item.branch ?? '');
  const r = await targetRunPassed(deps, ctx, item);
  await recordTransition(ctx, 'gatekeeper', item, 'verify_run', {
    stepIndex: idx,
    meta: { verifyPasses: (meta.verifyPasses ?? 0) + (r.passed ? 1 : 0), verifyFailures: (meta.verifyFailures ?? 0) + (r.passed ? 0 : 1), ...(r.passed ? {} : { lastFailureMessage: r.message }) },
  }, 'verify_run', { run: idx, of: ctx.cfg.limits.verificationRuns, passed: r.passed, ...(r.passed ? {} : { failureMessage: r.message }) });
}

async function phasePr(ctx: GatekeeperCtx, deps: GatekeeperDeps, cp: Checkpoint): Promise<void> {
  const item = cp.data;
  const branch = item.branch ?? '';
  await withGithubBackoff(() => deps.git.push(branch), deps.sleep);
  let pr = await withGithubBackoff(() => deps.github.findPrByHead(branch), deps.sleep);
  pr ??= await withGithubBackoff(
    () =>
      deps.github.openPr({
        head: branch,
        base: ctx.cfg.baseBranch,
        title: item.type === 'flaky_test' ? `ledgerline: stabilise "${item.testName}"` : `ledgerline: resolve ${item.sonarRuleKey} in ${item.file}`,
        body: `Opened by Ledgerline (item \`${item.id}\`, attempt ${item.attempts}).\n\n${item.type === 'flaky_test' ? `Verified ${cp.meta?.verifyPasses ?? 0}/${ctx.cfg.limits.verificationRuns} passing re-runs.` : `Resolves SonarQube issue ${item.sonarIssueKey}.`}\n\nLabelled \`${GATE_LABEL}\` only after the SonarQube gate and the ratchet pass. Ledgerline never merges.`,
      }),
    deps.sleep,
  );
  await recordTransition(ctx, 'gatekeeper', { ...item, prUrl: pr.url }, 'gate_check', { meta: { prNumber: pr.number, gateStatus: undefined } }, 'pr_opened', { pr: pr.number, url: pr.url, branch });
}

const signature = (ctx: GatekeeperCtx, i: SonarIssue) => `${i.rule}|${componentToPath(ctx.cfg.sonar.projectKey, i.component)}|${i.message}`;

function countBySignature(ctx: GatekeeperCtx, issues: SonarIssue[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const i of issues) m.set(signature(ctx, i), (m.get(signature(ctx, i)) ?? 0) + 1);
  return m;
}

/**
 * Comparing multisets of rule|file|message between main and the PR makes this independent of whether SonarQube
 * lists every issue in a changed file or only new-code issues: an issue that was on main and is not on the PR is
 * "resolved"; one on the PR in excess of main is "new".
 */
const targetSignature = (ctx: GatekeeperCtx, item: WorkItem) => `${item.sonarRuleKey}|${item.file}|${item.sonarMessage}`;
const newIssueCount = (main: Map<string, number>, pr: Map<string, number>) =>
  [...pr].reduce((n, [sig, c]) => n + Math.max(0, c - (main.get(sig) ?? 0)), 0);

async function phaseGate(ctx: GatekeeperCtx, deps: GatekeeperDeps, cp: Checkpoint): Promise<void> {
  const item = cp.data;
  const pr = cp.meta?.prNumber ?? 0;
  const gate = await deps.sonar.getQualityGate(ctx.cfg.sonar.projectKey, pr);
  if (gate.reason === 'analysis_timeout') {
    await revertAndEnd(ctx, deps, cp, 'queued_for_human', 'analysis_timeout', { reason: 'SonarQube analysis did not appear before the poll timeout' });
    return;
  }
  if (gate.status !== 'OK') {
    const failing = gate.conditions.filter((c) => c.status === 'ERROR').map((c) => `${c.metric}=${c.actual}`).join(', ');
    await failAttempt(ctx, deps, cp, 'sonar_gate', `SonarQube quality gate ERROR${failing === '' ? '' : `: ${failing}`}`);
    return;
  }
  if (item.type === 'quality_issue') {
    const main = countBySignature(ctx, await deps.sonar.listTestFileIssues(ctx.cfg.sonar.projectKey));
    const onPr = countBySignature(ctx, await deps.sonar.listTestFileIssues(ctx.cfg.sonar.projectKey, { pullRequest: pr }));
    const sig = targetSignature(ctx, item);
    if ((onPr.get(sig) ?? 0) >= (main.get(sig) ?? 0)) {
      await failAttempt(ctx, deps, cp, 'issue_not_resolved', `SonarQube still reports ${item.sonarRuleKey} "${item.sonarMessage}" in ${item.file}`);
      return;
    }
  }
  await recordTransition(ctx, 'gatekeeper', item, 'gate_check', { meta: { gateStatus: 'OK' } }, 'sonar_gate_ok', { pr, conditions: gate.conditions });
}

/**
 * Dual ratchet. flaky_count: open flaky items, minus this one if it is a flaky fix, plus tests that fail in a
 * whole-file run on the fix commit and are not already known open items. sonar_issue_count: issues on main,
 * minus the target if it is a quality fix (confirmed gone), plus issues on the PR in excess of main (see
 * newIssueCount). Either metric rising reverts the branch.
 */
async function phaseRatchet(ctx: GatekeeperCtx, deps: GatekeeperDeps, cp: Checkpoint): Promise<void> {
  const item = cp.data;
  const meta = cp.meta as CheckpointMeta;
  const pr = meta.prNumber ?? 0;
  await deps.git.checkout(item.branch ?? '');
  const whole = await deps.exec({ cwd: ctx.cfg.repoPath, command: ctx.cfg.testCommand, file: item.file, timeoutMs: PER_RUN_TIMEOUT_MS });
  const known = new Set((await ctx.cps.listLatest()).filter((c) => c.data.type === 'flaky_test' && c.data.status !== 'stabilised' && c.data.file === item.file).map((c) => c.data.testName));
  const collateral = whole.outcomes.filter((o) => o.status === 'failed' && !known.has(o.fullName)).length;
  const mainIssues = countBySignature(ctx, await deps.sonar.listTestFileIssues(ctx.cfg.sonar.projectKey));
  const prIssues = countBySignature(ctx, await deps.sonar.listTestFileIssues(ctx.cfg.sonar.projectKey, { pullRequest: pr }));
  const flakyBefore = meta.flakyBefore ?? 0;
  const sonarBefore = meta.sonarBefore ?? 0;
  const flakyAfter = flakyBefore - (item.type === 'flaky_test' ? 1 : 0) + collateral;
  const sonarAfter = sonarBefore - (item.type === 'quality_issue' ? 1 : 0) + newIssueCount(mainIssues, prIssues);
  const entries = [evaluateRatchet('flaky_count', flakyBefore, flakyAfter, item.id), evaluateRatchet('sonar_issue_count', sonarBefore, sonarAfter, item.id)];
  await createRatchetLedger(join(ctx.cfg.runsDir, 'ratchet.jsonl')).recordOnce(entries);
  const regressed = entries.filter((e) => e.verdict === 'regressed');
  if (regressed.length > 0) {
    const metrics = regressed.map((e) => `${e.metric} ${e.before} -> ${e.after}`).join('; ');
    await revertAndEnd(ctx, deps, cp, 'rejected', 'ratchet_regressed', { reason: `ratchet regressed: ${metrics}`, metrics: regressed.map((e) => e.metric) });
    return;
  }
  await recordTransition(ctx, 'gatekeeper', item, 'ratchet', { meta: { flakyAfter, sonarAfter, newCollateralFailures: collateral } }, 'ratchet_held', { flaky: [flakyBefore, flakyAfter], sonar: [sonarBefore, sonarAfter] });
}

async function phaseLabel(ctx: GatekeeperCtx, deps: GatekeeperDeps, cp: Checkpoint): Promise<void> {
  const item = cp.data;
  const pr = cp.meta?.prNumber ?? 0;
  const labels = await withGithubBackoff(() => deps.github.getLabels(pr), deps.sleep);
  if (!labels.includes(GATE_LABEL)) await withGithubBackoff(() => deps.github.addLabel(pr, GATE_LABEL), deps.sleep);
  await deps.git.checkoutBase(ctx.cfg.baseBranch);
  await recordTransition(ctx, 'gatekeeper', { ...item, status: 'stabilised' }, 'terminal', {}, 'gate_pass', { attempt: item.attempts, pr, prUrl: item.prUrl ?? '' });
}

/** Run the Gatekeeper on one item until it needs the Fixer again or reaches a terminal state. Resumable at every step. */
export async function verifyItem(ctx: GatekeeperCtx, deps: GatekeeperDeps, itemId: string): Promise<void> {
  const started = Date.now();
  let attempt = 0;
  try {
    for (let guard = 0; guard < 100; guard++) {
      const cp = await ctx.cps.latest(itemId);
      if (cp === undefined) return;
      attempt = cp.data.attempts;
      const phase = decidePhase(cp, ctx.cfg.limits.verificationRuns);
      if (phase === 'idle') return;
      if (phase === 'diff') await phaseDiff(ctx, deps, cp);
      else if (phase === 'runs') await phaseRuns(ctx, deps, cp);
      else if (phase === 'verify_failed') {
        const m = cp.meta as CheckpointMeta;
        const n = ctx.cfg.limits.verificationRuns;
        await failAttempt(ctx, deps, cp, 'verification', `${m.verifyFailures}/${n} verification runs failed (still flaky)${m.lastFailureMessage ? `: ${m.lastFailureMessage}` : ''}`);
      } else if (phase === 'pr') await phasePr(ctx, deps, cp);
      else if (phase === 'gate') await phaseGate(ctx, deps, cp);
      else if (phase === 'ratchet') await phaseRatchet(ctx, deps, cp);
      else await phaseLabel(ctx, deps, cp);
    }
  } finally {
    if (attempt > 0) {
      await createSpendLedger(join(ctx.cfg.runsDir, 'spend.jsonl')).record({ ts: new Date().toISOString(), workItemId: itemId, attempt, agent: 'gatekeeper', wallClockMs: Date.now() - started });
    }
  }
}

/**
 * Dry run: check the uncommitted Tirion change in the working tree. No checkpoints, no push, no PR, no SonarQube.
 * Everything is logged as dry_run_gate entries.
 */
export async function verifyDryRun(ctx: GatekeeperCtx, deps: GatekeeperDeps, itemId: string): Promise<void> {
  const cp = await ctx.cps.latest(itemId);
  if (cp === undefined) return;
  const item = cp.data;
  const { files, targetSource } = await collectChanges(deps, item, '', null);
  const violations = checkAntiSuppression({ targetFile: item.file, targetSource, files });
  await ctx.ledger.append({ agent: 'gatekeeper', action: 'dry_run_gate', subject: itemId, detail: { stage: 'anti_suppression', ok: violations.length === 0, violations } });
  if (violations.length > 0 || item.type !== 'flaky_test') return;
  let passes = 0;
  for (let i = 0; i < ctx.cfg.limits.verificationRuns; i++) if ((await targetRunPassed(deps, ctx, item)).passed) passes++;
  await ctx.ledger.append({ agent: 'gatekeeper', action: 'dry_run_gate', subject: itemId, detail: { stage: 'verification', passes, of: ctx.cfg.limits.verificationRuns, ok: passes === ctx.cfg.limits.verificationRuns } });
}

async function main(): Promise<void> {
  const [mode, itemId] = process.argv.slice(2);
  if ((mode !== 'verify' && mode !== 'dry-run') || itemId === undefined) throw new Error('usage: gatekeeper.ts <verify|dry-run> <itemId>');
  try { process.loadEnvFile('.env'); } catch { /* env may come from the real environment */ }
  const parent = process.ppid;
  setInterval(() => { if (process.ppid !== parent) process.exit(137); }, 500).unref(); // never outlive the worker
  const cfg = loadConfig();
  const ctx: GatekeeperCtx = { cfg, ledger: createDecisionLedger(join(cfg.runsDir, 'ledger.jsonl')), cps: createCheckpointStore(cfg.runsDir) };
  const deps: GatekeeperDeps = {
    git: createGit(cfg.repoPath),
    github: createGithubClient({ apiUrl: cfg.githubApiUrl, token: cfg.githubToken, repo: cfg.githubRepo }),
    sonar: createSonarClient({ hostUrl: cfg.sonar.hostUrl, token: cfg.sonar.token, pollTimeoutMs: cfg.limits.sonarPollTimeoutMs }),
    exec: runTests,
    readWorking: async (p) => readFile(join(cfg.repoPath, p), 'utf8').catch(() => null),
  };
  await (mode === 'verify' ? verifyItem : verifyDryRun)(ctx, deps, itemId);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => {
    console.error(e);
    process.exit(e instanceof GithubError ? 75 : 1);
  });
}
