import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { Config } from '../config.ts';
import type { DecisionLedger } from '../ledger/decisionLedger.ts';
import { recordTransition, type CheckpointStore } from '../state/checkpoints.ts';
import type { RunHandle } from '../state/store.ts';
import type { LedgerAgent, WorkItem } from '../types.ts';
import { workItemId } from '../util/hash.ts';
import { runTests, type TestOutcome } from '../integrations/testRunner.ts';

export type AgentCtx = { cfg: Config; ledger: DecisionLedger; cps: CheckpointStore; run: RunHandle };

export const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage']);
const PER_RUN_TIMEOUT_MS = 120_000;

export async function listTestFiles(repoPath: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) await walk(join(dir, e.name));
      } else if (TEST_FILE_RE.test(e.name)) {
        out.push(relative(repoPath, join(dir, e.name)).split(sep).join('/'));
      }
    }
  }
  await walk(repoPath);
  return out.sort();
}

export type FlakyPattern = 'randomness' | 'timing' | 'order-dependent' | 'unknown';

/** Slice of the file that belongs to one test, so a Math.random elsewhere does not taint every test. */
export function extractTestSource(source: string, fullName: string): string {
  // the test title is the tail of the full name; try progressively shorter tails
  const words = fullName.split(' ');
  for (let i = 0; i < words.length; i++) {
    const tail = words.slice(i).join(' ');
    const at = source.indexOf(tail);
    if (at >= 0) {
      const rest = source.slice(at);
      const next = rest.slice(tail.length).search(/\n\s*(it|test)(\.\w+)?\s*\(/);
      return next < 0 ? rest : rest.slice(0, tail.length + next);
    }
  }
  return source;
}

/** Heuristic classification (the spec leaves "match on failure message / test name heuristics" open). */
export function classifyFlakyPattern(text: string): FlakyPattern {
  if (/Math\.random|\brandom|shuffle|uuid|nanoid/i.test(text)) return 'randomness';
  if (/setTimeout|setInterval|Date\.now|performance\.now|time(d)? ?out|elapsed|\bdelay|\bsleep|within \d+\s?ms|\bdeadline/i.test(text)) return 'timing';
  if (/shared (state|counter)|previous test|test order|execution order|\border\b|\bleak|module-level|\bcounter\b|\bglobal/i.test(text)) return 'order-dependent';
  return 'unknown';
}

/**
 * Write a newly detected item. Items not on the allowlist are parked as queued_for_human straight
 * away and are never claimable. Returns false if the item already exists (any status): detection
 * never overwrites progress.
 */
export async function registerWorkItem(
  ctx: AgentCtx,
  agent: Extract<LedgerAgent, 'runner' | 'issueCollector'>,
  item: WorkItem,
  detail: Record<string, unknown>,
): Promise<boolean> {
  if ((await ctx.cps.latest(item.id)) !== undefined) return false;
  await recordTransition(ctx, agent, item, 'detect', {}, 'detected', { type: item.type, file: item.file, onAllowlist: item.onAllowlist, ...detail });
  if (!item.onAllowlist) {
    await recordTransition(ctx, agent, { ...item, status: 'queued_for_human' }, 'terminal', { meta: { failureReason: 'not_on_allowlist' } }, 'queued_for_human', { reason: 'not_on_allowlist' });
  }
  return true;
}

/**
 * Runner (Technical_spec.md 4.1): run each test file N times, flag tests that both pass and fail.
 * Resumes from the persisted cursor (last completed test file); one pass per nightly window.
 */
export async function runRunner(ctx: AgentCtx, deps: { exec?: typeof runTests } = {}): Promise<WorkItem[]> {
  const { cfg, ledger, run } = ctx;
  if (run.state().runnerPassComplete) return [];
  const exec = deps.exec ?? runTests;
  const files = await listTestFiles(cfg.repoPath);
  const created: WorkItem[] = [];

  for (let cursor = run.state().runnerCursor; cursor < files.length; cursor++) {
    const file = files[cursor] as string;
    const per = new Map<string, { passed: number; failed: number; messages: Set<string> }>();
    for (let i = 1; i <= cfg.limits.flakinessRuns; i++) {
      const r = await exec({ cwd: cfg.repoPath, command: cfg.testCommand, file, timeoutMs: PER_RUN_TIMEOUT_MS });
      if (r.outcomes.length === 0) {
        await ledger.append({ agent: 'runner', action: 'run_error', subject: file, detail: { run: i, exitCode: r.exitCode, timedOut: r.timedOut, error: r.error ?? 'no test results parsed' } });
        continue;
      }
      for (const o of r.outcomes as TestOutcome[]) {
        if (o.status === 'skipped') continue;
        const s = per.get(o.fullName) ?? { passed: 0, failed: 0, messages: new Set<string>() };
        if (o.status === 'passed') s.passed++;
        else {
          s.failed++;
          o.failureMessages.forEach((m) => s.messages.add(m));
        }
        per.set(o.fullName, s);
      }
    }

    let source = '';
    try {
      source = await readFile(join(cfg.repoPath, file), 'utf8');
    } catch {
      /* classification falls back to name + messages */
    }
    for (const [testName, s] of [...per.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (!(s.failed > 0 && s.passed > 0)) continue;
      const total = s.passed + s.failed;
      const messages = [...s.messages];
      const pattern = classifyFlakyPattern(`${testName}\n${messages.join('\n')}\n${source === '' ? '' : extractTestSource(source, testName)}`);
      const item: WorkItem = {
        id: workItemId(cfg.githubRepo, file, testName),
        type: 'flaky_test',
        file,
        testName,
        runs: { total, passed: s.passed, failed: s.failed },
        flakinessScore: s.failed / total,
        failureMessages: messages,
        status: 'detected',
        attempts: 0,
        onAllowlist: cfg.allowlist.flakyPatterns.includes(pattern),
      };
      if (await registerWorkItem(ctx, 'runner', item, { testName, runs: item.runs, flakinessScore: item.flakinessScore, pattern })) created.push(item);
    }
    await run.patch({ runnerCursor: cursor + 1 }); // checkpoint after each file
  }
  await run.patch({ runnerPassComplete: true });
  await ledger.append({ agent: 'runner', action: 'scan_complete', subject: 'suite', detail: { files: files.length, flakyDetectedThisPass: created.length } });
  return created;
}
