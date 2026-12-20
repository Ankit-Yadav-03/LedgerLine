import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { runFixer, type FixerDeps } from '../agents/fixer.ts';
import { runIssueCollector } from '../agents/issueCollector.ts';
import { runRunner, type AgentCtx } from '../agents/runner.ts';
import type { Config } from '../config.ts';
import { GithubError, createGit } from '../integrations/github.ts';
import { createSonarClient, type SonarClient } from '../integrations/sonarqube.ts';
import { callTirion } from '../integrations/tirion.ts';
import type { runTests } from '../integrations/testRunner.ts';
import { createDecisionLedger } from '../ledger/decisionLedger.ts';
import { createCheckpointStore, reconcileLedger } from '../state/checkpoints.ts';
import { openRun } from '../state/store.ts';
import type { LedgerAgent } from '../types.ts';

export const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

export type Crew = { cfg: Config; ctx: AgentCtx; fdeps: FixerDeps; sonar: Pick<SonarClient, 'listTestFileIssues'>; exec: typeof runTests | undefined };

/** Run the Gatekeeper as its own OS process. Exit 75 means GitHub rate limits were still failing after backoff. */
export function spawnGatekeeper(cfg: Config, mode: 'verify' | 'dry-run', itemId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(cfg.root, 'src/agents/gatekeeper.ts'), mode, itemId], { cwd: cfg.root, stdio: ['ignore', 'inherit', 'inherit'], env: process.env });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else if (code === 75) reject(new GithubError(429, 'GitHub rate limit still failing after backoff (Gatekeeper exit 75)', null));
      else reject(new Error(`Gatekeeper exited with code ${code} for ${itemId}`));
    });
  });
}

/** Overrides exist so tests can run the whole wiring in-process; production passes none. */
export type CrewOverrides = Partial<{
  callTirion: FixerDeps['callTirion'];
  sonar: Crew['sonar'];
  exec: typeof runTests;
  gatekeeper: (mode: 'verify' | 'dry-run', itemId: string) => Promise<void>;
}>;

export async function createCrew(cfg: Config, o: CrewOverrides = {}): Promise<Crew> {
  const ledger = createDecisionLedger(join(cfg.runsDir, 'ledger.jsonl'));
  const cps = createCheckpointStore(cfg.runsDir);
  const run = await openRun(cfg.runsDir);
  const gatekeeper = o.gatekeeper ?? ((mode, id) => spawnGatekeeper(cfg, mode, id));
  return {
    cfg,
    ctx: { cfg, ledger, cps, run },
    exec: o.exec,
    sonar: o.sonar ?? createSonarClient({ hostUrl: cfg.sonar.hostUrl, token: cfg.sonar.token, pollTimeoutMs: cfg.limits.sonarPollTimeoutMs }),
    fdeps: {
      callTirion: o.callTirion ?? callTirion,
      git: createGit(cfg.repoPath),
      isolateErrors: true,
      onReady: (id) => gatekeeper('verify', id),
      onDryRunVerify: (id) => gatekeeper('dry-run', id),
    },
  };
}

const agentFor = (step: string): LedgerAgent => (step === 'verify_run' || step === 'gate_check' || step === 'ratchet' ? 'gatekeeper' : 'fixer');

/**
 * Startup recovery. Repairs a torn ledger tail left by a SIGKILL, restores the nightly-cap counter from the claim
 * checkpoints (never resets it), repairs ledger entries lost between a checkpoint and its ledger write, and logs
 * `resumed` for the run and for every in-flight item with the exact point it will continue from.
 */
export async function recoverOnStart(ctx: AgentCtx): Promise<void> {
  const { ledger, cps, run } = ctx;
  const { droppedBytes } = await ledger.recover();
  const counted = await cps.claimedInWindow(run.id);
  if (counted > run.state().claimedTonight) await run.patch({ claimedTonight: counted });
  if (!run.resumed) return;

  const inFlight = (await cps.listLatest()).filter((c) => c.data.status === 'claimed' || c.data.status === 'fixing' || c.data.status === 'verifying');
  for (const cp of inFlight) await reconcileLedger(ctx, cp.workItemId, agentFor(cp.step));
  const claimedTonight = run.state().claimedTonight;
  await ledger.append({ agent: 'runner', action: 'resumed', subject: 'run', detail: { runId: run.id, tick: run.state().tick, claimedTonight, droppedBytes, inFlight: inFlight.length } });
  for (const cp of inFlight) {
    const verifying = cp.data.status === 'verifying' && cp.step === 'verify_run';
    await ledger.append({
      agent: agentFor(cp.step),
      action: 'resumed',
      subject: cp.workItemId,
      detail: { status: cp.data.status, lastStep: cp.step, ...(verifying ? { nextVerifyRun: (cp.stepIndex ?? 0) + 1 } : {}), claimedTonight },
    });
  }
}

/** One tick: finish in-flight work, detect (Runner + IssueCollector), then fix and verify new work. */
export async function runTick(crew: Crew): Promise<void> {
  const { ctx, fdeps, sonar, cfg, exec } = crew;
  const tick = ctx.run.state().tick + 1;
  log(`tick ${tick}: start`);

  async function stage(agent: LedgerAgent, name: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      if (e instanceof GithubError) throw e; // rate limits stop the run (reported honestly by the caller)
      log(`tick ${tick}: ${name} failed: ${(e as Error).message}`);
      await ctx.ledger.append({ agent, action: 'tick_error', subject: 'tick', detail: { stage: name, error: (e as Error).message } });
    }
  }

  await stage('fixer', 'resume in-flight', () => runFixer(ctx, fdeps, { inFlightOnly: true }));
  await stage('runner', 'base checkout', () => fdeps.git.checkoutBase(cfg.baseBranch));
  await stage('runner', 'runner', () => runRunner(ctx, exec === undefined ? {} : { exec }));
  await stage('issueCollector', 'issueCollector', () => runIssueCollector(ctx, sonar));
  await stage('fixer', 'fixer', () => runFixer(ctx, fdeps));

  await ctx.run.patch({ tick });
  await ctx.run.checkpoint(`tick ${tick} complete`);
  log(`tick ${tick}: done (claimed ${ctx.run.state().claimedTonight}/${cfg.limits.maxFixesPerNight})`);
}
