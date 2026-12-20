You are resolving ONE SonarQube issue in test code of a Node.js/TypeScript project. Work only inside
the current directory, which is a git checkout on a dedicated branch. Do NOT run git commit;
Ledgerline commits for you after you finish.

## Target
- File: {{file}}
- SonarQube rule: {{ruleKey}} (severity {{severity}})
- Issue message: {{issueMessage}}

{{previousAttempt}}
## Hard constraints (non-negotiable)
- Resolve the named SonarQube issue only.
- Do NOT change test behaviour or reduce assertion count.
- Only modify the flagged file and its direct imports.
- If resolving would change test behaviour, reply "UNSTABLE" and make no changes.
