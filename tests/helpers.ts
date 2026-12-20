import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadConfig, type Config } from '../src/config.ts';
import { createDecisionLedger } from '../src/ledger/decisionLedger.ts';
import type { AgentCtx } from '../src/agents/runner.ts';
import { createCheckpointStore } from '../src/state/checkpoints.ts';
import { openRun } from '../src/state/store.ts';

export type Sandbox = { dir: string; repo: string; runs: string; cfg: Config; ctx: AgentCtx };

/** A temp repo dir + temp runs dir + real config files from the project root. Never touches ./runs. */
export async function makeSandbox(files: Record<string, string> = {}, env: Record<string, string> = {}): Promise<Sandbox> {
  const dir = await mkdtemp(join(tmpdir(), 'ledgerline-sbx-'));
  const repo = join(dir, 'repo');
  const runs = join(dir, 'runs');
  await mkdir(repo, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(repo, rel)), { recursive: true });
    await writeFile(join(repo, rel), text, 'utf8');
  }
  const cfg = loadConfig(
    { TARGET_REPO_PATH: repo, RUNS_DIR: runs, GITHUB_REPO: 'owner/sample', SONAR_PROJECT_KEY: 'proj', ...env },
    process.cwd(),
  );
  const ledger = createDecisionLedger(join(runs, 'ledger.jsonl'));
  const cps = createCheckpointStore(runs);
  const run = await openRun(runs);
  return { dir, repo, runs, cfg, ctx: { cfg, ledger, cps, run } };
}

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFile } from 'node:fs/promises';
import { recordTransition } from '../src/state/checkpoints.ts';
import type { WorkItem } from '../src/types.ts';
import { workItemId } from '../src/util/hash.ts';
import type { TirionResult } from '../src/integrations/tirion.ts';

const execFileP = promisify(execFile);
export const sh = async (cwd: string, cmd: string, args: string[]) => (await execFileP(cmd, args, { cwd })).stdout.trim();

export async function initGit(repo: string): Promise<void> {
  await sh(repo, 'git', ['init', '-q', '-b', 'main']);
  await sh(repo, 'git', ['config', 'user.name', 'T']);
  await sh(repo, 'git', ['config', 'user.email', 't@t.t']);
  await sh(repo, 'git', ['add', '-A']);
  await sh(repo, 'git', ['commit', '-q', '-m', 'init']);
}

export const flakyItem = (file: string, testName: string, over: Partial<WorkItem> = {}): WorkItem => ({
  id: workItemId('owner/sample', file, testName),
  type: 'flaky_test', file, testName, runs: { total: 10, passed: 7, failed: 3 }, flakinessScore: 0.3,
  failureMessages: ['expected false to be true'], status: 'detected', attempts: 0, onAllowlist: true, ...over,
});

export async function seedItem(sbx: Sandbox, item: WorkItem): Promise<WorkItem> {
  await recordTransition(sbx.ctx, 'runner', item, 'detect', {}, 'detected', {});
  return item;
}

export type TirionBehaviour = (call: number, cwd: string, prompt: string) => Promise<{ stdout?: string; exitCode?: number; timedOut?: boolean } | void>;

/** Scripted stand-in for the Tirion CLI. Records every prompt it was given. */
export function fakeTirion(behaviour: TirionBehaviour = async (_n, cwd) => { await appendFile(join(cwd, 'tests/a.test.ts'), '\n// fixed\n'); }) {
  const prompts: string[] = [];
  const fn = async (o: { prompt: string; cwd: string }): Promise<TirionResult> => {
    prompts.push(o.prompt);
    const r = (await behaviour(prompts.length, o.cwd, o.prompt)) ?? {};
    return { exitCode: r.exitCode ?? 0, stdout: r.stdout ?? 'ok', stderr: '', timedOut: r.timedOut ?? false, wallClockMs: 3 };
  };
  return { fn, prompts };
}
