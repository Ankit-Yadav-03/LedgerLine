import { rm } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { runIssueCollector } from '../src/agents/issueCollector.ts';
import type { SonarIssue } from '../src/integrations/sonarqube.ts';
import { makeSandbox, type Sandbox } from './helpers.ts';

let sbx: Sandbox;
afterEach(() => rm(sbx.dir, { recursive: true, force: true }));

const issue = (key: string, rule: string, file: string): SonarIssue => ({ key, rule, severity: 'MAJOR', component: `proj:${file}`, message: `msg ${key}` });

describe('IssueCollector', () => {
  it('turns SonarQube issues into quality_issue work items, allowlisting by rule key', async () => {
    sbx = await makeSandbox();
    const sonar = { listTestFileIssues: async () => [issue('K1', 'typescript:S1764', 'tests/a.test.ts'), issue('K2', 'typescript:S9999', 'tests/b.test.ts')] };
    const items = await runIssueCollector(sbx.ctx, sonar);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ type: 'quality_issue', file: 'tests/a.test.ts', sonarIssueKey: 'K1', sonarRuleKey: 'typescript:S1764', sonarSeverity: 'MAJOR', sonarMessage: 'msg K1', status: 'detected', onAllowlist: true });
    expect(items[1]?.onAllowlist).toBe(false);
    expect((await sbx.ctx.cps.latest(items[0]!.id))?.data.status).toBe('detected');
    expect((await sbx.ctx.cps.latest(items[1]!.id))?.data.status).toBe('queued_for_human');
    const actions = (await sbx.ctx.ledger.entries()).map((e) => `${e.agent}:${e.action}`);
    expect(actions).toEqual(['issueCollector:detected', 'issueCollector:detected', 'issueCollector:queued_for_human', 'issueCollector:scan_complete']);
  });
  it('is idempotent across ticks', async () => {
    sbx = await makeSandbox();
    const sonar = { listTestFileIssues: async () => [issue('K1', 'typescript:S1764', 'tests/a.test.ts')] };
    expect(await runIssueCollector(sbx.ctx, sonar)).toHaveLength(1);
    await sbx.ctx.cps.claim((await sbx.ctx.cps.listLatest())[0]!.workItemId, 'w');
    expect(await runIssueCollector(sbx.ctx, sonar)).toHaveLength(0);
    expect((await sbx.ctx.cps.listLatest())[0]?.data.status).toBe('claimed');
  });
});
