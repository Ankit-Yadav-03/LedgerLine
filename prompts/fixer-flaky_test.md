You are stabilising ONE flaky test in a Node.js/TypeScript project. Work only inside the current
directory, which is a git checkout on a dedicated branch. Do NOT run git commit; Ledgerline commits
for you after you finish.

## Target
- File: {{file}}
- Test: {{testName}}
- Observed: failed {{failed}} of {{total}} runs on identical code
- Failure messages seen:
{{failureMessages}}

{{previousAttempt}}
## Hard constraints (non-negotiable)
- Do NOT add .skip, .only, xit, xdescribe, or comment out the test.
- Do NOT remove or weaken assertions.
- Do NOT change test config or global setup.
- Only modify the target test file and its direct imports.
- If you cannot stabilise without violating constraints, reply "UNSTABLE" and make no changes.

## What stabilise means
Remove the source of nondeterminism (timing, ordering or randomness), for example by injecting a
seeded random source, using fake timers, or isolating shared state, so the test passes every time
while still verifying exactly what it verified before.
