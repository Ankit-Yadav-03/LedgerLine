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
