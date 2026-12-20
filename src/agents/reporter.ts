import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import type { DecisionLedger, VerifyResult } from '../ledger/decisionLedger.ts';
import type { CheckpointStore } from '../state/checkpoints.ts';
import type { RunHandle } from '../state/store.ts';
import type { Checkpoint, LedgerEntry, RatchetEntry, SpendEntry, WorkItem } from '../types.ts';
import { readJsonlLines } from '../util/jsonl.ts';

// Reporter (Technical_spec.md 4.5). Sections: Stabilised / Needs you / Still flaky / Still has issues /
// Ratchet / Spend / Nightly cap status / Honest note.

export type ReportInput = {
  now: Date;
  runId: string;
  dryRun: boolean;
  cap: { max: number; claimed: number };
  verificationRuns: number;
  items: Checkpoint[];
  entries: LedgerEntry[];
  spend: SpendEntry[];
  ratchet: RatchetEntry[];
  ledgerCheck: VerifyResult;
};

const IN_FLIGHT = new Set<WorkItem['status']>(['detected', 'claimed', 'fixing', 'verifying']);

const label = (i: WorkItem) =>
  i.type === 'flaky_test' ? `"${i.testName}" in \`${i.file}\`` : `${i.sonarRuleKey}: ${i.sonarMessage} in \`${i.file}\``;

function needsYouReason(cp: Checkpoint): string {
  const m = cp.meta?.failureReason;
  if (m !== undefined && m !== '') return m === 'not_on_allowlist' ? 'not on the safe-issue allowlist, never attempted' : m;
  if (cp.data.status === 'unresolved') return 'Tirion replied UNSTABLE: it could not fix this without violating the constraints';
  return 'no reason recorded';
}

export const istDate = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);

export function buildReport(r: ReportInput): string {
  const byLabel = (a: Checkpoint, b: Checkpoint) => label(a.data).localeCompare(label(b.data));
  const items = [...r.items].sort(byLabel);
  const stabilised = items.filter((c) => c.data.status === 'stabilised');
  const needsYou = items.filter((c) => ['queued_for_human', 'unresolved', 'rejected'].includes(c.data.status));
  const stillFlaky = items.filter((c) => c.data.type === 'flaky_test' && IN_FLIGHT.has(c.data.status));
  const stillIssues = items.filter((c) => c.data.type === 'quality_issue' && IN_FLIGHT.has(c.data.status));
  const count = (a: string) => r.entries.filter((e) => e.action === a).length;
  const L: string[] = [];

  L.push(`# Ledgerline morning report — ${istDate(r.now)}`, '');
  L.push(`Run \`${r.runId}\` · generated ${r.now.toISOString()}${r.dryRun ? ' · **DRY RUN: nothing was branched, committed or opened**' : ''}`);
  L.push(r.ledgerCheck.ok
    ? `Ledger: chain intact, ${r.ledgerCheck.entries} entries, head \`${r.ledgerCheck.headHash}\``
    : `Ledger: **CHAIN BROKEN at seq ${r.ledgerCheck.seq}: ${r.ledgerCheck.reason}**`, '');

  L.push(`## Stabilised (${stabilised.length})`, '');
  if (stabilised.length === 0) L.push('Nothing was stabilised.');
  for (const c of stabilised) L.push(`- ${label(c.data)} — ${c.data.type === 'flaky_test' ? 'flaky test' : 'SonarQube issue'}, attempt ${c.data.attempts}, ${c.data.prUrl ?? 'no PR url recorded'}`);
  L.push('');

  L.push(`## Needs you (${needsYou.length})`, '');
  if (needsYou.length === 0) L.push('Nothing needs a human.');
  for (const c of needsYou) L.push(`- [${c.data.status}] ${label(c.data)} — ${needsYouReason(c)}`);
  L.push('');

  L.push(`## Still flaky (${stillFlaky.length})`, '');
  if (stillFlaky.length === 0) L.push('No flaky tests are waiting or in flight.');
  for (const c of stillFlaky) L.push(`- [${c.data.status}] ${label(c.data)} — failed ${c.data.runs?.failed ?? '?'}/${c.data.runs?.total ?? '?'} runs when detected`);
  L.push('');

  L.push(`## Still has issues (${stillIssues.length})`, '');
  if (stillIssues.length === 0) L.push('No SonarQube issues are waiting or in flight.');
  for (const c of stillIssues) L.push(`- [${c.data.status}] ${label(c.data)}`);
  L.push('');

  L.push('## Ratchet (both metrics may never rise)', '');
  for (const metric of ['flaky_count', 'sonar_issue_count'] as const) {
    const rows = r.ratchet.filter((x) => x.metric === metric);
    const first = rows[0];
    const last = rows.at(-1);
    const regressed = rows.filter((x) => x.verdict === 'regressed').length;
    L.push(first === undefined || last === undefined
      ? `- ${metric}: no ratchet events recorded`
      : `- ${metric}: ${first.before} -> ${last.after} across ${rows.length} decisions, ${regressed} regression${regressed === 1 ? '' : 's'} caught and reverted`);
  }
  L.push('');

  L.push('## Spend', '');
  if (r.spend.length === 0) L.push('No spend recorded.');
  else {
    for (const agent of ['fixer', 'gatekeeper'] as const) {
      const rows = r.spend.filter((s) => s.agent === agent);
      const ms = rows.reduce((a, s) => a + s.wallClockMs, 0);
      L.push(`- ${agent}: ${rows.length} entries, ${(ms / 1000).toFixed(1)} s wall-clock`);
    }
    const tokens = r.spend.some((s) => s.inputTokens !== undefined || s.outputTokens !== undefined);
    L.push(tokens
      ? `- tokens: ${r.spend.reduce((a, s) => a + (s.inputTokens ?? 0), 0)} in / ${r.spend.reduce((a, s) => a + (s.outputTokens ?? 0), 0)} out`
      : '- tokens: not recorded (the Tirion CLI output did not report them)');
  }
  L.push('');

  L.push('## Nightly cap status', '');
  L.push(`${r.cap.claimed} of ${r.cap.max} claims used.${count('nightly_cap_reached') > 0 ? ' **Cap reached: detection continued but no new work was claimed.**' : ''}`, '');

  L.push('## Honest note', '');
  const claimed = items.filter((c) => c.meta?.windowKey === r.runId).length;
  L.push(`- ${claimed} item${claimed === 1 ? '' : 's'} claimed this window; ${stabilised.length} stabilised, ${needsYou.length} need a human, ${stillFlaky.length + stillIssues.length} still waiting.`);
  L.push(`- ${count('gate_fail')} Gatekeeper rejection${count('gate_fail') === 1 ? '' : 's'}, ${count('retry')} retr${count('retry') === 1 ? 'y' : 'ies'}, ${count('anti_suppression_fail')} anti-suppression rejection${count('anti_suppression_fail') === 1 ? '' : 's'}, ${count('ratchet_regressed')} ratchet regression${count('ratchet_regressed') === 1 ? '' : 's'}.`);
  if (count('run_error') > 0) L.push(`- ${count('run_error')} test run${count('run_error') === 1 ? '' : 's'} produced no parseable results and ${count('run_error') === 1 ? 'was' : 'were'} skipped (ledger \`run_error\`).`);
  if (count('resumed') + count('ledger_repair') > 0) L.push(`- The worker resumed after an interruption ${count('resumed')} time(s); ${count('ledger_repair')} ledger entr${count('ledger_repair') === 1 ? 'y was' : 'ies were'} repaired.`);
  const flakyFixed = stabilised.filter((c) => c.data.type === 'flaky_test' && c.data.flakinessScore !== undefined);
  if (flakyFixed.length > 0) {
    const worst = flakyFixed.reduce((a, c) => ((1 - (c.data.flakinessScore ?? 0)) > (1 - (a.data.flakinessScore ?? 0)) ? c : a));
    const p = (1 - (worst.data.flakinessScore ?? 0)) ** r.verificationRuns;
    L.push(`- Passing ${r.verificationRuns}/${r.verificationRuns} re-runs is evidence, not proof. ${label(worst.data)} failed ${(100 * (worst.data.flakinessScore ?? 0)).toFixed(0)}% of runs when detected; an unfixed test with that rate would still pass ${r.verificationRuns} in a row ${(100 * p).toFixed(0)}% of the time. Review the diffs.`);
  }
  L.push('- Nothing was merged. Every PR needs a human.');
  L.push('- The ledger head above detects tampering or a gap, but deleting the newest entries leaves a valid chain: keep a copy of the head hash from an earlier report to detect truncation.');
  return `${L.join('\n')}\n`;
}

/** Short Discord message (limit 2000 chars). The full report is the file. */
export function discordSummary(r: ReportInput, reportPath: string): string {
  const stabilised = r.items.filter((c) => c.data.status === 'stabilised');
  const needsYou = r.items.filter((c) => ['queued_for_human', 'unresolved', 'rejected'].includes(c.data.status));
  const lines = [
    `**Ledgerline morning report — ${istDate(r.now)}**${r.dryRun ? ' (DRY RUN)' : ''}`,
    `Stabilised: ${stabilised.length} · Needs you: ${needsYou.length} · Claims: ${r.cap.claimed}/${r.cap.max}`,
    ...needsYou.slice(0, 8).map((c) => `• [${c.data.status}] ${label(c.data)}`),
    needsYou.length > 8 ? `• …and ${needsYou.length - 8} more` : '',
    `Ledger: ${r.ledgerCheck.ok ? `intact, head ${r.ledgerCheck.headHash.slice(0, 12)}` : 'CHAIN BROKEN'}`,
    `Full report: ${reportPath}`,
  ].filter((l) => l !== '');
  const msg = lines.join('\n');
  return msg.length <= 2000 ? msg : `${msg.slice(0, 1990)}…`;
}

export type ReporterCtx = { cfg: Config; ledger: DecisionLedger; cps: CheckpointStore; run: RunHandle };

async function readRows<T>(path: string): Promise<T[]> {
  return (await readJsonlLines(path)).lines.map((l) => JSON.parse(l) as T);
}

/** Write runs/reports/morning-YYYY-MM-DD.md and post the summary to Discord. A webhook failure never fails the report. */
export async function runReporter(ctx: ReporterCtx, deps: { fetchImpl?: typeof fetch; now?: () => Date } = {}): Promise<{ path: string; markdown: string }> {
  const { cfg, ledger, cps, run } = ctx;
  const now = (deps.now ?? (() => new Date()))();
  const input: ReportInput = {
    now,
    runId: run.id,
    dryRun: cfg.dryRun,
    cap: { max: cfg.limits.maxFixesPerNight, claimed: run.state().claimedTonight },
    verificationRuns: cfg.limits.verificationRuns,
    items: await cps.listLatest(),
    entries: await ledger.entries(),
    spend: await readRows<SpendEntry>(join(cfg.runsDir, 'spend.jsonl')),
    ratchet: await readRows<RatchetEntry>(join(cfg.runsDir, 'ratchet.jsonl')),
    ledgerCheck: await ledger.verify(),
  };
  const markdown = buildReport(input);
  const path = join(cfg.runsDir, 'reports', `morning-${istDate(now)}.md`);
  await mkdir(join(cfg.runsDir, 'reports'), { recursive: true });
  await writeFile(path, markdown, 'utf8');
  await ledger.append({ agent: 'reporter', action: 'report_written', subject: 'report', detail: { path, ledgerHead: input.ledgerCheck.ok ? input.ledgerCheck.headHash : null } });

  if (cfg.discordWebhookUrl === undefined) {
    await ledger.append({ agent: 'reporter', action: 'discord_skipped', subject: 'report', detail: { reason: 'DISCORD_WEBHOOK_URL not set' } });
  } else {
    try {
      const res = await (deps.fetchImpl ?? fetch)(cfg.discordWebhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: discordSummary(input, path), allowed_mentions: { parse: [] } }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await ledger.append({ agent: 'reporter', action: 'discord_sent', subject: 'report', detail: {} });
    } catch (e) {
      await ledger.append({ agent: 'reporter', action: 'discord_failed', subject: 'report', detail: { error: (e as Error).message } });
    }
  }
  return { path, markdown };
}
