// Assertions for scripts/crash-test.sh. Modes: `snapshot` (right after the SIGKILL) and `verify` (after the restart finished).
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FileDurableRunStore } from '@future-agi/omega-core';
import { createDecisionLedger, verifyLedgerFile } from '../../src/ledger/decisionLedger.ts';
import { createCheckpointStore } from '../../src/state/checkpoints.ts';
import type { LedgerEntry } from '../../src/types.ts';

const [mode, runsDir, victim, snapFile, tirionLog, mockState] = process.argv.slice(2) as [string, string, string, string, string, string];
const ledger = createDecisionLedger(join(runsDir, 'ledger.jsonl'));

async function claimedTonight(): Promise<number> {
  const runs = await new FileDurableRunStore(join(runsDir, 'checkpoints', '_run.json')).list('running');
  return Number((runs.at(-1)?.metadata as { claimedTonight?: number } | undefined)?.claimedTonight ?? -1);
}

if (mode === 'snapshot') {
  const files = readdirSync(join(runsDir, 'checkpoints', victim)).filter((f) => /-verify-\d+\.json$/.test(f)).sort();
  const last = files.at(-1) ?? '';
  const snap = {
    lastVerifyIndex: Number(/-verify-(\d+)\.json$/.exec(last)?.[1] ?? -1),
    claimedTonight: await claimedTonight(),
    ledgerEntries: (await ledger.entries()).length,
  };
  writeFileSync(snapFile, JSON.stringify(snap));
  console.log(`snapshot: victim ${victim.slice(0, 8)} killed after verify run ${snap.lastVerifyIndex}, claimedTonight=${snap.claimedTonight}, ledger entries=${snap.ledgerEntries}`);
} else {
  const snap = JSON.parse(readFileSync(snapFile, 'utf8')) as { lastVerifyIndex: number; claimedTonight: number };
  const N = snap.lastVerifyIndex;
  const entries = await ledger.entries();
  const items = await createCheckpointStore(runsDir).listLatest();
  const vcp = items.find((c) => c.workItemId === victim)!;
  const mine = (e: LedgerEntry) => e.subject === victim;
  const checks: Array<[string, boolean, string]> = [];
  const check = (name: string, cond: boolean, detail = '') => checks.push([name, cond, detail]);

  const chain = await verifyLedgerFile(join(runsDir, 'ledger.jsonl'));
  check('hash chain intact after kill + resume', chain.ok, chain.ok ? `${chain.entries} entries` : chain.reason);

  const runResumed = entries.find((e) => e.action === 'resumed' && e.subject === 'run');
  const itemResumed = entries.find((e) => e.action === 'resumed' && mine(e));
  check('ledger has a run-level `resumed` entry', runResumed !== undefined);
  check(`ledger has \`resumed\` for the victim at verify_run ${N + 1}`, itemResumed?.detail.nextVerifyRun === N + 1, JSON.stringify(itemResumed?.detail));
  check('nightly-cap counter was restored, not reset, by the restart', itemResumed?.detail.claimedTonight === snap.claimedTonight && runResumed?.detail.claimedTonight === snap.claimedTonight, `before kill ${snap.claimedTonight}, at resume ${String(itemResumed?.detail.claimedTonight)}`);

  const tirionCalls = entries.filter((e) => e.action === 'tirion_call' && mine(e));
  const perAttempt = new Map<unknown, number>();
  tirionCalls.forEach((e) => perAttempt.set(e.detail.attempt, (perAttempt.get(e.detail.attempt) ?? 0) + 1));
  check('no attempt has a second tirion_call after the restart', [...perAttempt.values()].every((n) => n === 1), JSON.stringify([...perAttempt]));
  const log = existsSync(tirionLog) ? readFileSync(tirionLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { file: string; test?: string; rule?: string }) : [];
  const targetCalls = log.filter((l) => l.file === vcp.data.file && (vcp.data.type === 'flaky_test' ? l.test === vcp.data.testName : l.rule === vcp.data.sonarRuleKey));
  check('the Tirion process itself was started exactly once per recorded attempt (not just the ledger)', targetCalls.length === tirionCalls.length, `${targetCalls.length} process starts vs ${tirionCalls.length} tirion_call entries`);

  const after = entries.filter((e) => mine(e) && itemResumed !== undefined && e.seq > itemResumed.seq);
  const firstEnd = after.findIndex((e) => e.action === 'gate_fail' || e.action === 'gate_pass' || e.action === 'anti_suppression_fail');
  const runsAfter = after.slice(0, firstEnd < 0 ? undefined : firstEnd).filter((e) => e.action === 'verify_run').map((e) => Number(e.detail.run));
  check(`no verify_run index <= ${N} after the resume`, runsAfter.every((r) => r > N), JSON.stringify(runsAfter));
  const segment: number[] = [];
  for (const e of entries.filter(mine)) {
    if (e.action === 'diff_check_pass') segment.length = 0;
    if (e.action === 'verify_run') segment.push(Number(e.detail.run));
    if (e.action === 'gate_fail' || e.action === 'gate_pass') break;
  }
  check('across the kill, each verification run of the victim\'s attempt is logged exactly once, in order', JSON.stringify(segment) === JSON.stringify([...Array(10).keys()].map((i) => i + 1)), JSON.stringify(segment));

  const state = JSON.parse(readFileSync(mockState, 'utf8')) as { prs: Array<{ head: string; labels: string[]; open: boolean }> };
  const heads = state.prs.map((p) => p.head);
  check('no branch has two PRs (one PR for the victim, not two)', new Set(heads).size === heads.length, `${heads.length} PRs`);

  const terminal = new Set(['stabilised', 'unresolved', 'rejected', 'queued_for_human']);
  check('every item reached a terminal state', items.every((c) => terminal.has(c.data.status)), items.map((c) => c.data.status).join(','));
  const stabilised = items.filter((c) => c.data.status === 'stabilised');
  check('every stabilised item has a PR carrying gate-green; nothing was merged', stabilised.every((c) => c.data.prUrl !== undefined) && state.prs.filter((p) => p.labels.includes('gate-green')).length === stabilised.length, `${stabilised.length} stabilised`);
  check('at least one quality_issue item resolved end-to-end', stabilised.some((c) => c.data.type === 'quality_issue'));

  const retry429 = items.find((c) => c.data.testName?.includes('retries on 429'));
  const seq429 = entries.filter((e) => e.subject === retry429?.workItemId).map((e) => e.action);
  const iFail = seq429.indexOf('gate_fail');
  check('headline beat: gate_fail -> retry -> gate_pass for the throttled-retry test', iFail >= 0 && seq429[iFail + 1] === 'retry' && seq429.at(-1) === 'gate_pass' && retry429?.data.attempts === 2, seq429.filter((a) => /gate|retry|tirion/.test(a)).join(' > '));

  const ratchet = readFileSync(join(runsDir, 'ratchet.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { metric: string });
  check('ratchet.jsonl has events for both metrics', ratchet.some((r) => r.metric === 'flaky_count') && ratchet.some((r) => r.metric === 'sonar_issue_count'), `${ratchet.length} rows`);
  const spend = readFileSync(join(runsDir, 'spend.jsonl'), 'utf8');
  check('spend.jsonl records both fixer and gatekeeper', spend.includes('"agent":"fixer"') && spend.includes('"agent":"gatekeeper"'));
  check('a morning report was written', existsSync(join(runsDir, 'reports')) && readdirSync(join(runsDir, 'reports')).some((f) => f.startsWith('morning-')));

  for (const [name, ok, detail] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`);
  console.log('\nfinal item states:');
  for (const c of [...items].sort((a, b) => a.data.type.localeCompare(b.data.type))) console.log(`  ${c.data.status.padEnd(12)} attempts=${c.data.attempts}  ${c.data.type === 'flaky_test' ? c.data.testName : `${c.data.sonarRuleKey} ${c.data.file}`}`);
  if (checks.some(([, ok]) => !ok)) process.exit(1);
}
