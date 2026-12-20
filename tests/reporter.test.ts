import { readFile, rm } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { buildReport, discordSummary, istDate, runReporter, type ReportInput } from '../src/agents/reporter.ts';
import { GENESIS_HASH } from '../src/util/hash.ts';
import type { Checkpoint, WorkItem } from '../src/types.ts';
import { flakyItem, makeSandbox, seedItem, type Sandbox } from './helpers.ts';

let sbx: Sandbox;
afterEach(() => sbx && rm(sbx.dir, { recursive: true, force: true }));

const cp = (item: WorkItem, meta: Checkpoint['meta'] = {}): Checkpoint => ({ workItemId: item.id, step: 'terminal', ts: '', data: item, meta });
const quality = (over: Partial<WorkItem> = {}): WorkItem => ({ id: 'q'.repeat(40), type: 'quality_issue', file: 'tests/b.test.ts', sonarRuleKey: 'typescript:S1764', sonarMessage: 'identical operands', status: 'detected', attempts: 0, onAllowlist: true, ...over });

const base = (over: Partial<ReportInput> = {}): ReportInput => ({
  now: new Date('2026-12-21T01:30:00Z'), runId: 'run1', dryRun: false, cap: { max: 8, claimed: 3 }, verificationRuns: 10,
  items: [], entries: [], spend: [], ratchet: [], ledgerCheck: { ok: true, entries: 5, headHash: 'ab'.repeat(32) }, ...over,
});

describe('buildReport', () => {
  it('has every spec section, in order', () => {
    const md = buildReport(base());
    const headings = md.split('\n').filter((l) => l.startsWith('## ')).map((l) => l.replace(/ \(.*$/, ''));
    expect(headings).toEqual(['## Stabilised', '## Needs you', '## Still flaky', '## Still has issues', '## Ratchet', '## Spend', '## Nightly cap status', '## Honest note']);
    expect(md).toContain('Nothing was stabilised.');
    expect(md).toContain('Nothing was merged.');
  });
  it('lists stabilised items with PR, and routes queued/unresolved/rejected to Needs you with the real reason', () => {
    const md = buildReport(base({ items: [
      cp(flakyItem('tests/a.test.ts', 'rolls dice', { status: 'stabilised', attempts: 2, prUrl: 'https://gh/pr/1', flakinessScore: 0.1 }), { windowKey: 'run1' }),
      cp(flakyItem('tests/a.test.ts', 'mystery', { status: 'queued_for_human' }), { failureReason: 'not_on_allowlist' }),
      cp(flakyItem('tests/a.test.ts', 'hopeless', { status: 'unresolved' })),
      cp(flakyItem('tests/a.test.ts', 'sneaky', { status: 'rejected' }), { failureReason: 'suppressor_added in tests/a.test.ts' }),
      cp(flakyItem('tests/a.test.ts', 'waiting', { status: 'detected' })),
      cp(quality({ status: 'verifying' })),
    ] }));
    expect(md).toContain('## Stabilised (1)');
    expect(md).toContain('"rolls dice" in `tests/a.test.ts` — flaky test, attempt 2, https://gh/pr/1');
    expect(md).toContain('## Needs you (3)');
    expect(md).toContain('[queued_for_human] "mystery" in `tests/a.test.ts` — not on the safe-issue allowlist, never attempted');
    expect(md).toContain('[unresolved] "hopeless" in `tests/a.test.ts` — Tirion replied UNSTABLE');
    expect(md).toContain('[rejected] "sneaky" in `tests/a.test.ts` — suppressor_added in tests/a.test.ts');
    expect(md).toContain('## Still flaky (1)');
    expect(md).toContain('## Still has issues (1)');
    expect(md).toContain('typescript:S1764: identical operands in `tests/b.test.ts`');
  });
  it('summarises the ratchet per metric, including caught regressions', () => {
    const row = (metric: 'flaky_count' | 'sonar_issue_count', before: number, after: number) => ({ ts: '', metric, before, after, verdict: after > before ? ('regressed' as const) : ('held' as const), action: after > before ? ('revert' as const) : ('none' as const), workItemId: 'i' });
    const md = buildReport(base({ ratchet: [row('flaky_count', 5, 4), row('flaky_count', 4, 3), row('sonar_issue_count', 6, 7), row('sonar_issue_count', 6, 5)] }));
    expect(md).toContain('- flaky_count: 5 -> 3 across 2 decisions, 0 regressions caught and reverted');
    expect(md).toContain('- sonar_issue_count: 6 -> 5 across 2 decisions, 1 regression caught and reverted');
  });
  it('spend is wall-clock, and says tokens were not recorded rather than inventing them', () => {
    const s = (agent: 'fixer' | 'gatekeeper', ms: number) => ({ ts: '', workItemId: 'i', attempt: 1, agent, wallClockMs: ms });
    const md = buildReport(base({ spend: [s('fixer', 4000), s('fixer', 6000), s('gatekeeper', 2500)] }));
    expect(md).toContain('- fixer: 2 entries, 10.0 s wall-clock');
    expect(md).toContain('- gatekeeper: 1 entries, 2.5 s wall-clock');
    expect(md).toContain('tokens: not recorded');
  });
  it('reports nightly cap status and a reached cap', () => {
    const e = { seq: 0, ts: '', agent: 'fixer', action: 'nightly_cap_reached', subject: 'nightly_cap', detail: {}, prevHash: GENESIS_HASH, hash: 'h' } as const;
    expect(buildReport(base({ entries: [e] }))).toContain('3 of 8 claims used. **Cap reached');
    expect(buildReport(base())).toContain('3 of 8 claims used.\n');
  });
  it('honest note: counts rejections/retries and computes how likely a 10/10 pass is for the flakiest fix', () => {
    const entry = (action: string) => ({ seq: 0, ts: '', agent: 'gatekeeper', action, subject: 'i', detail: {}, prevHash: '', hash: '' }) as const;
    const md = buildReport(base({
      entries: [entry('gate_fail'), entry('retry'), entry('anti_suppression_fail'), entry('run_error'), entry('ledger_repair')],
      items: [cp(flakyItem('f', 'x', { status: 'stabilised', flakinessScore: 0.1 }), { windowKey: 'run1' })],
    }));
    expect(md).toContain('1 Gatekeeper rejection, 1 retry, 1 anti-suppression rejection, 0 ratchet regressions.');
    expect(md).toContain('1 test run produced no parseable results');
    expect(md).toContain('1 ledger entry was repaired');
    expect(md).toContain('failed 10% of runs when detected; an unfixed test with that rate would still pass 10 in a row 35% of the time');
  });
  it('flags a broken ledger chain loudly and marks a dry run', () => {
    const md = buildReport(base({ dryRun: true, ledgerCheck: { ok: false, entries: 3, seq: 3, reason: 'hash mismatch (entry was modified)' } }));
    expect(md).toContain('CHAIN BROKEN at seq 3');
    expect(md).toContain('DRY RUN');
  });
  it('uses the IST calendar date', () => expect(istDate(new Date('2026-12-20T20:00:00Z'))).toBe('2026-12-21'));
});

describe('discordSummary', () => {
  it('stays under 2000 characters however many items need you', () => {
    const items = Array.from({ length: 60 }, (_, i) => cp(flakyItem('tests/a.test.ts', `a very long test name ${'x'.repeat(100)} ${i}`, { status: 'queued_for_human' })));
    const m = discordSummary(base({ items }), 'runs/reports/morning-2026-12-21.md');
    expect(m.length).toBeLessThanOrEqual(2000);
    expect(m).toContain('…and 52 more');
  });
});

describe('runReporter', () => {
  it('writes the dated report, logs it, and posts to Discord without mentions', async () => {
    sbx = await makeSandbox({}, { DISCORD_WEBHOOK_URL: 'https://discord.test/hook' });
    await seedItem(sbx, flakyItem('tests/a.test.ts', 'rolls dice'));
    const calls: Array<{ url: string; body: { content: string; allowed_mentions: unknown } }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => { calls.push({ url, body: JSON.parse(String(init.body)) }); return new Response(null, { status: 204 }); }) as unknown as typeof fetch;
    const { path, markdown } = await runReporter(sbx.ctx, { fetchImpl, now: () => new Date('2026-12-21T01:30:00Z') });
    expect(path.endsWith('reports/morning-2026-12-21.md')).toBe(true);
    expect(await readFile(path, 'utf8')).toBe(markdown);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://discord.test/hook');
    expect(calls[0]?.body.allowed_mentions).toEqual({ parse: [] });
    expect((await sbx.ctx.ledger.entries()).map((e) => e.action)).toEqual(['detected', 'report_written', 'discord_sent']);
    expect(await sbx.ctx.ledger.verify()).toMatchObject({ ok: true });
  });
  it('a failing webhook is logged, not thrown, and the report still exists', async () => {
    sbx = await makeSandbox({}, { DISCORD_WEBHOOK_URL: 'https://discord.test/hook' });
    const fetchImpl = (async () => new Response('', { status: 500 })) as unknown as typeof fetch;
    const { path } = await runReporter(sbx.ctx, { fetchImpl });
    expect(await readFile(path, 'utf8')).toContain('# Ledgerline morning report');
    const failed = (await sbx.ctx.ledger.entries()).find((e) => e.action === 'discord_failed');
    expect(failed?.detail).toEqual({ error: 'HTTP 500' });
  });
  it('without a webhook it says so in the ledger', async () => {
    sbx = await makeSandbox();
    await runReporter(sbx.ctx);
    expect((await sbx.ctx.ledger.entries()).map((e) => e.action)).toEqual(['report_written', 'discord_skipped']);
  });
});
