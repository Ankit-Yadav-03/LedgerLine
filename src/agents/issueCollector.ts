import { componentToPath, type SonarClient } from '../integrations/sonarqube.ts';
import type { WorkItem } from '../types.ts';
import { workItemId } from '../util/hash.ts';
import { registerWorkItem, type AgentCtx } from './runner.ts';

/**
 * IssueCollector (Technical_spec.md 4.2): SonarQube issues on test files become work items.
 * This is what makes SonarQube a work-item input and not only a gate.
 */
export async function runIssueCollector(ctx: AgentCtx, sonar: Pick<SonarClient, 'listTestFileIssues'>): Promise<WorkItem[]> {
  const { cfg, ledger } = ctx;
  const issues = await sonar.listTestFileIssues(cfg.sonar.projectKey);
  const created: WorkItem[] = [];
  for (const issue of issues) {
    const file = componentToPath(cfg.sonar.projectKey, issue.component);
    const item: WorkItem = {
      id: workItemId(cfg.githubRepo, file, issue.key),
      type: 'quality_issue',
      file,
      sonarIssueKey: issue.key,
      sonarRuleKey: issue.rule,
      sonarSeverity: issue.severity,
      sonarMessage: issue.message,
      status: 'detected',
      attempts: 0,
      onAllowlist: cfg.allowlist.sonarRuleKeys.includes(issue.rule),
    };
    if (await registerWorkItem(ctx, 'issueCollector', item, { sonarIssueKey: issue.key, rule: issue.rule, severity: issue.severity })) created.push(item);
  }
  await ledger.append({ agent: 'issueCollector', action: 'scan_complete', subject: 'sonarqube', detail: { openTestFileIssues: issues.length, newItems: created.length } });
  return created;
}
