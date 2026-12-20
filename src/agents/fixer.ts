import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GithubError, type Git } from '../integrations/github.ts';
import type { callTirion as callTirionFn } from '../integrations/tirion.ts';
import { createSpendLedger } from '../ledger/spendLedger.ts';
import { recordTransition } from '../state/checkpoints.ts';
import { MAX_ATTEMPTS, type Checkpoint, type CheckpointMeta, type WorkItem, type WorkItemType } from '../types.ts';
import type { AgentCtx } from './runner.ts';

/** Verbatim from Technical_spec.md 4.3. The prompt files must contain every line; buildFixerPrompt enforces it. */
export const HARD_CONSTRAINTS: Record<WorkItemType, readonly string[]> = {
  flaky_test: [
    '- Do NOT add .skip, .only, xit, xdescribe, or comment out the test.',
    '- Do NOT remove or weaken assertions.',
    '- Do NOT change test config or global setup.',
    '- Only modify the target test file and its direct imports.',
    '- If you cannot stabilise without violating constraints, reply "UNSTABLE" and make no changes.',
  ],
  quality_issue: [
    '- Resolve the named SonarQube issue only.',
    '- Do NOT change test behaviour or reduce assertion count.',
    '- Only modify the flagged file and its direct imports.',
    '- If resolving would change test behaviour, reply "UNSTABLE" and make no changes.',
  ],
};

export class MissingConstraintsError extends Error {}

/**
 * The only way the Fixer builds a Tirion prompt. Throws, so Tirion is never called, if the item
 * type's template is missing or does not contain every hard-constraint line.
 */
export async function buildFixerPrompt(promptsDir: string, item: WorkItem, failureReason?: string): Promise<string> {
  const template = await readFile(join(promptsDir, `fixer-${item.type}.md`), 'utf8');
  const previousAttempt =
    failureReason === undefined || failureReason === ''
      ? ''
      : `## Previous attempt failed\nAttempt ${item.attempts} was rejected: ${failureReason}\nDo not repeat that approach.\n\n`;
  const vars: Record<string, string> =
    item.type === 'flaky_test'
      ? {
          file: item.file,
          testName: item.testName ?? '',
          failed: String(item.runs?.failed ?? '?'),
          total: String(item.runs?.total ?? '?'),
          failureMessages: (item.failureMessages ?? []).map((m) => `  - ${m}`).join('\n') || '  (none captured)',
          previousAttempt,
        }
      : {
          file: item.file,
          ruleKey: item.sonarRuleKey ?? '',
          severity: item.sonarSeverity ?? '',
          issueMessage: item.sonarMessage ?? '',
          previousAttempt,
        };
  const prompt = template.replace(/\{\{(\w+)\}\}/g, (m, k: string) => {
    const v = vars[k];
    if (v === undefined) throw new Error(`prompt template for ${item.type} has unknown placeholder ${m}`);
    return v;
  });
  for (const line of HARD_CONSTRAINTS[item.type]) {
    if (!prompt.includes(line)) throw new MissingConstraintsError(`fixer-${item.type}.md is missing hard constraint: ${line}`);
  }
  return prompt;
}

export const branchName = (item: WorkItem, attempt: number) =>
  `ledgerline/${item.type}/${item.id}${attempt > 1 ? `-attempt-${attempt}` : ''}`;
export const commitSubject = (item: WorkItem) => `ledgerline: ${item.type} ${item.id}`;

export type FixerDeps = {
  callTirion: typeof callTirionFn;
  git: Git;
  /** Called when an item has a commit and is ready for the Gatekeeper (a separate process). */
  onReady: (itemId: string) => Promise<void>;
  /** Dry run: called with the Tirion change sitting uncommitted in the working tree. */
  onDryRunVerify: (itemId: string) => Promise<void>;
  /** Production: one failing item is logged (item_error) and skipped instead of blocking the night. Tests leave it off. */
  isolateErrors?: boolean;
};

type Step = 'none' | 'attempt' | 'commit' | 'exhausted' | 'handoff' | 'done';

/** What the Fixer must do next for an item, from its latest checkpoint alone. Pure: this is the resume logic. */
export function nextFixerStep(cp: Checkpoint): Step {
  const { status } = cp.data;
  const meta = cp.meta ?? {};
  if (status === 'stabilised' || status === 'unresolved' || status === 'rejected' || status === 'queued_for_human') return 'done';
  if (status === 'detected') return 'none';
  if (status === 'verifying') return 'handoff';
  if (status === 'claimed') return 'attempt';
  // fixing
  if (meta.commitSha !== undefined) return 'handoff';
  if (meta.tirionOutcome === 'changed') return 'commit';
  return cp.data.attempts < MAX_ATTEMPTS ? 'attempt' : 'exhausted';
}

const tailOf = (s: string, n = 2000) => (s.length > n ? s.slice(-n) : s);

async function callWithConstraints(ctx: AgentCtx, deps: FixerDeps, item: WorkItem, reason: string | undefined) {
  const prompt = await buildFixerPrompt(ctx.cfg.promptsDir, item, reason);
  const res = await deps.callTirion({ prompt, cwd: ctx.cfg.repoPath, timeoutMs: ctx.cfg.tirionTimeoutMs, bin: ctx.cfg.tirionBin });
  const declared = /^\s*UNSTABLE\s*$/m.test(res.stdout);
  return { res, declared };
}

async function attemptStep(ctx: AgentCtx, deps: FixerDeps, cp: Checkpoint): Promise<void> {
  const { cfg, ledger } = ctx;
  const item = cp.data;
  const n = item.attempts + 1;
  const branch = branchName(item, n);
  const spend = createSpendLedger(join(cfg.runsDir, 'spend.jsonl'));

  await deps.git.checkoutBase(cfg.baseBranch);
  const baseSha = await deps.git.headSha();
  await deps.git.startBranch(branch, cfg.baseBranch);

  const { res, declared } = await callWithConstraints(ctx, deps, item, cp.meta?.failureReason);
  if ((await deps.git.headSha()) !== baseSha) await deps.git.resetSoft(baseSha); // Tirion committed itself: collapse so changes are uncommitted
  const changed = (await deps.git.statusPorcelain()) !== '';
  const outcome: NonNullable<CheckpointMeta['tirionOutcome']> =
    res.exitCode !== 0 || res.timedOut ? 'error' : declared ? 'unstable' : changed ? 'changed' : 'no_change';
  const failureReason =
    outcome === 'error' ? (res.timedOut ? 'Tirion timed out' : `Tirion exited with code ${res.exitCode}`) : outcome === 'no_change' ? 'Tirion made no changes' : undefined;

  await recordTransition(ctx, 'fixer', { ...item, status: 'fixing', attempts: n, branch }, 'tirion_call',
    { meta: { tirionOutcome: outcome, baseSha, commitSha: undefined, verifyPasses: undefined, verifyFailures: undefined, failureReason } },
    'tirion_call', { attempt: n, branch, exitCode: res.exitCode, timedOut: res.timedOut, outcome, wallClockMs: res.wallClockMs, stdoutTail: tailOf(res.stdout), stderrTail: tailOf(res.stderr) });
  await spend.record({ ts: new Date().toISOString(), workItemId: item.id, attempt: n, agent: 'fixer', modelCalls: 1, wallClockMs: res.wallClockMs });

  if (outcome === 'changed') return; // next loop iteration commits
  await deps.git.discardWorkingChanges();
  await deps.git.checkoutBase(cfg.baseBranch);
  await deps.git.deleteBranch(branch);
  if (outcome === 'unstable') {
    await recordTransition(ctx, 'fixer', { ...item, status: 'unresolved', attempts: n, branch }, 'terminal', { meta: { tirionOutcome: outcome } }, 'fixer_declined', { attempt: n, reason: 'Tirion replied UNSTABLE' });
  } else if (n < MAX_ATTEMPTS) {
    await ledger.append({ agent: 'fixer', action: 'retry', subject: item.id, detail: { reason: failureReason ?? '', nextAttempt: n + 1 } });
  }
}

async function commitStep(ctx: AgentCtx, deps: FixerDeps, cp: Checkpoint): Promise<void> {
  const item = cp.data;
  const branch = item.branch ?? branchName(item, item.attempts);
  const subject = commitSubject(item);
  await deps.git.checkout(branch);
  const baseSha = cp.meta?.baseSha ?? '';
  const head = await deps.git.headSha();
  // Duplicate-commit guard (Technical_spec.md section 9): a crash after `git commit` must not commit twice.
  const sha = head !== baseSha && (await deps.git.lastSubject()) === subject ? head : await deps.git.commitAll(subject);
  const files = await deps.git.changedFiles(baseSha, sha);
  await recordTransition(ctx, 'fixer', { ...item, status: 'fixing' }, 'commit', { meta: { commitSha: sha } }, 'commit', { sha, branch, attempt: item.attempts, files });
}

async function exhaustedStep(ctx: AgentCtx, cp: Checkpoint): Promise<void> {
  await recordTransition(ctx, 'fixer', { ...cp.data, status: 'queued_for_human' }, 'terminal', {}, 'attempts_exhausted', { attempts: cp.data.attempts, reason: cp.meta?.failureReason ?? 'unknown' });
}

/** Drive one claimed item through Tirion + commit, hand it to the Gatekeeper, and continue if the Gatekeeper asks for a retry. */
export async function processItem(ctx: AgentCtx, deps: FixerDeps, itemId: string): Promise<void> {
  for (let guard = 0; guard < 20; guard++) {
    const cp = await ctx.cps.latest(itemId);
    if (cp === undefined) return;
    const step = nextFixerStep(cp);
    if (step === 'attempt') await attemptStep(ctx, deps, cp);
    else if (step === 'commit') await commitStep(ctx, deps, cp);
    else if (step === 'exhausted') await exhaustedStep(ctx, cp);
    else if (step === 'handoff') {
      await deps.onReady(itemId);
      const after = await ctx.cps.latest(itemId);
      if (after?.data.lastCheckpoint === cp.data.lastCheckpoint) return; // Gatekeeper made no progress: do not spin
    } else return;
  }
}

async function dryRunItem(ctx: AgentCtx, deps: FixerDeps, item: WorkItem): Promise<void> {
  const { cfg, ledger, run } = ctx;
  const spend = createSpendLedger(join(cfg.runsDir, 'spend.jsonl'));
  await deps.git.checkoutDetached(cfg.baseBranch);
  const { res, declared } = await callWithConstraints(ctx, deps, item, undefined);
  const changed = (await deps.git.statusPorcelain()) !== '';
  const outcome = res.exitCode !== 0 || res.timedOut ? 'error' : declared ? 'unstable' : changed ? 'changed' : 'no_change';
  await ledger.append({ agent: 'fixer', action: 'dry_run_tirion', subject: item.id, detail: { exitCode: res.exitCode, outcome, wallClockMs: res.wallClockMs, stdoutTail: tailOf(res.stdout) } });
  await spend.record({ ts: new Date().toISOString(), workItemId: item.id, attempt: 1, agent: 'fixer', modelCalls: 1, wallClockMs: res.wallClockMs });
  if (outcome === 'changed') {
    const diff = await deps.git.workingDiff();
    await ledger.append({ agent: 'fixer', action: 'dry_run_diff', subject: item.id, detail: { wouldCommit: commitSubject(item), files: await deps.git.workingChangedFiles(), diff: diff.slice(0, 20_000) } });
    await deps.onDryRunVerify(item.id);
  }
  await deps.git.discardWorkingChanges();
  await deps.git.checkoutBase(cfg.baseBranch);
  await run.patch({ dryRunDone: [...run.state().dryRunDone, item.id], claimedTonight: run.state().claimedTonight + 1 });
  await ledger.append({ agent: 'fixer', action: 'dry_run_complete', subject: item.id, detail: { outcome, note: 'DRY_RUN: no branch, commit or PR was created; item status unchanged' } });
}

/** One Fixer pass: resume in-flight items, then claim new allowlisted ones while the nightly cap allows. */
export async function runFixer(ctx: AgentCtx, deps: FixerDeps, opts: { inFlightOnly?: boolean } = {}): Promise<void> {
  const { cfg, cps, ledger, run } = ctx;
  const all = await cps.listLatest();

  /** GitHub rate-limit exhaustion always stops the run; any other item failure is isolated only in production. */
  async function guarded(itemId: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      if (deps.isolateErrors !== true || e instanceof GithubError) throw e;
      await ledger.append({ agent: 'fixer', action: 'item_error', subject: itemId, detail: { error: (e as Error).message } });
    }
  }

  for (const cp of all.filter((c) => c.data.status === 'claimed' || c.data.status === 'fixing' || c.data.status === 'verifying')) {
    await guarded(cp.workItemId, () => processItem(ctx, deps, cp.workItemId));
  }
  if (opts.inFlightOnly === true) return;

  const detected = all
    .filter((c) => c.data.status === 'detected' && c.data.onAllowlist)
    .sort((a, b) => a.data.type.localeCompare(b.data.type) || a.workItemId.localeCompare(b.workItemId));
  for (const cp of detected) {
    if (cfg.dryRun && run.state().dryRunDone.includes(cp.workItemId)) continue;
    if (run.state().claimedTonight >= cfg.limits.maxFixesPerNight) {
      if (run.state().capLoggedFor !== run.id) {
        await ledger.append({ agent: 'fixer', action: 'nightly_cap_reached', subject: 'nightly_cap', detail: { cap: cfg.limits.maxFixesPerNight, claimedTonight: run.state().claimedTonight, stillDetected: detected.length } });
        await run.patch({ capLoggedFor: run.id });
      }
      return;
    }
    if (cfg.dryRun) {
      await guarded(cp.workItemId, () => dryRunItem(ctx, deps, cp.data));
      continue;
    }
    const claimed = await cps.claim(cp.workItemId, run.id);
    if (claimed === undefined) continue;
    await ledger.append({ agent: 'fixer', action: 'claim', subject: cp.workItemId, detail: { checkpoint: claimed.data.lastCheckpoint ?? '', windowKey: run.id } });
    await run.patch({ claimedTonight: run.state().claimedTonight + 1 });
    await guarded(cp.workItemId, () => processItem(ctx, deps, cp.workItemId));
  }
}
