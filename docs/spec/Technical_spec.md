# Ledgerline — Technical Spec

## 1. Stack

| Layer | Choice | Why |
|---|---|---|
| Runtime | Node.js 22.18+ | Required by Omega. |
| Language | TypeScript (ESM) | Type safety for agent contracts. |
| Orchestration | `@future-agi/omega-core`, `omega-sdk`, `omega-memory` | Durable runs, checkpoints, scheduling. |
| Code fixes | Tirion CLI headless (`tirion --prompt`) | Required; runtime fixer, and build-time generator (see §12). |
| Code quality | SonarQube Cloud Web API + GitHub checks | Gate authority *and* work-item source. |
| Source control | GitHub REST + `gh` CLI fallback | Branch/PR management. |
| Test runner | Vitest (sample repo) | Fast, deterministic output parsing. |
| Logging | JSONL files under `runs/` | Human-readable, diffable, demo-friendly. |
| Notifications | Discord webhook (morning report) | One env var, no OAuth. |

## 2. Repo structure

```text
ledgerline/
├── README.md
├── .env.example
├── config/
│   ├── allowlist.json           # safe-to-autofix SonarQube rule keys + flaky patterns
│   └── limits.json              # MAX_FIXES_PER_NIGHT, N, timeouts
├── package.json
├── tsconfig.json
├── docs/
│   ├── tirion-build-log.md
│   └── demo-storyboard.md
├── src/
│   ├── index.ts                 # entry: `npm run ledgerline`
│   ├── config.ts                # env + defaults, loads config/*.json
│   ├── omega/
│   │   ├── run.ts               # durable run setup
│   │   └── schedule.ts          # cron + durable-task
│   ├── agents/
│   │   ├── runner.ts
│   │   ├── issueCollector.ts    # pulls SonarQube issues on test files -> work items
│   │   ├── fixer.ts
│   │   ├── gatekeeper.ts
│   │   └── reporter.ts
│   ├── integrations/
│   │   ├── tirion.ts
│   │   ├── sonarqube.ts
│   │   ├── github.ts
│   │   └── testRunner.ts
│   ├── ledger/
│   │   ├── decisionLedger.ts    # hash chain
│   │   ├── spendLedger.ts
│   │   └── ratchet.ts           # dual metric: flaky count + issue count
│   ├── state/
│   │   ├── store.ts             # Omega durable store adapter
│   │   └── checkpoints.ts
│   └── util/
│       ├── hash.ts
│       ├── jsonl.ts
│       └── diff.ts              # anti-suppression checks
├── scripts/
│   ├── crash-test.sh
│   └── seed-flakes.sh           # also seeds 2-3 real SonarQube issues in test files
└── runs/
    ├── ledger.jsonl
    ├── spend.jsonl
    ├── ratchet.jsonl
    ├── checkpoints/
    └── README.md
```

## 3. Data model

### 3.1 Work item (unified — flaky test or SonarQube issue)

```ts
type WorkItemType = 'flaky_test' | 'quality_issue';

type WorkItem = {
  id: string;                 // sha1(repo + file + testName | issueKey)
  type: WorkItemType;
  file: string;
  // flaky_test fields
  testName?: string;
  runs?: { total: number; passed: number; failed: number };
  flakinessScore?: number;    // failed / total
  failureMessages?: string[]; // deduped
  // quality_issue fields
  sonarIssueKey?: string;
  sonarRuleKey?: string;
  sonarSeverity?: string;
  // shared
  status: 'detected' | 'claimed' | 'fixing' | 'verifying'
        | 'stabilised' | 'unresolved' | 'rejected' | 'queued_for_human';
  attempts: number;
  branch?: string;
  prUrl?: string;
  lastCheckpoint?: string;
  onAllowlist: boolean;       // computed at detection time against config/allowlist.json
};
```

Any item with `onAllowlist: false` goes straight to `queued_for_human` and is never claimed by the Fixer — this is the safe-issue allowlist control.

### 3.2 Decision ledger entry

```ts
type LedgerEntry = {
  seq: number;                // monotonic
  ts: string;                 // ISO8601
  agent: 'runner' | 'issueCollector' | 'fixer' | 'gatekeeper' | 'reporter';
  action: string;             // e.g. "claim", "tirion_call", "gate_fail", "retry", "gate_pass", "nightly_cap_reached"
  subject: string;            // work item id
  detail: Record<string, unknown>;
  prevHash: string;           // "0".repeat(64) for seq 0
  hash: string;               // sha256(canonicalJson(entryWithoutHash))
};
```

Chain rule: `entry.hash = sha256(prevHash + canonicalJson({seq, ts, agent, action, subject, detail}))`. `scripts/verify-ledger.ts` re-walks the file and fails on any break.

### 3.3 Spend ledger entry

```ts
type SpendEntry = {
  ts: string;
  workItemId: string;
  attempt: number;
  agent: 'fixer' | 'gatekeeper';
  modelCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
  wallClockMs: number;
};
```

No dollar figures. Tokens and wall-clock only — honest and verifiable.

### 3.4 Ratchet entry (dual metric)

```ts
type RatchetEntry = {
  ts: string;
  metric: 'flaky_count' | 'sonar_issue_count';
  before: number;
  after: number;
  verdict: 'held' | 'regressed';
  action: 'none' | 'revert';
  workItemId: string;
};
```

### 3.5 Config files

```json
// config/allowlist.json
{
  "flakyPatterns": ["timing", "order-dependent", "randomness"],
  "sonarRuleKeys": ["typescript:S5863", "typescript:S1764"]
}
```

```json
// config/limits.json
{
  "maxFixesPerNight": 8,
  "flakinessRuns": 10,
  "verificationRuns": 10,
  "sonarPollTimeoutMs": 300000
}
```

## 4. Agent specifications

### 4.1 Runner

**Inputs:** repo path, test command, N (default 10), timeout per run.
**Outputs:** `WorkItem[]` of type `flaky_test` with status `detected`.
**Behaviour:**

1. Read checkpoint `runner.cursor` — resume from last completed test file.
2. For each test file, run the suite N times with deterministic env (`TZ=UTC`, fixed seed if supported).
3. Parse output (Vitest JSON reporter → stable).
4. Compute flakiness score. If `failed > 0 && passed > 0` → flaky.
5. Check item against `config/allowlist.json` flaky patterns (match on failure message / test name heuristics); set `onAllowlist`.
6. Persist work items to durable store. Checkpoint after each file.
7. Emit ledger entry `detected`.

**Idempotency:** if a work item id already exists in store with a terminal status (`stabilised`, `unresolved`, `rejected`), skip.

### 4.2 IssueCollector

**Inputs:** SonarQube project key, path filter for test files.
**Outputs:** `WorkItem[]` of type `quality_issue` with status `detected`.
**Behaviour:**

1. Call `GET /api/issues/search?componentKeys=<project>&resolved=false` filtered to test-file paths.
2. For each open issue, build a `WorkItem` with `sonarIssueKey`, `sonarRuleKey`, `sonarSeverity`.
3. Check `sonarRuleKey` against `config/allowlist.json`; set `onAllowlist`.
4. Persist, checkpoint, ledger entry `detected`.

This is the component that makes SonarQube a work-item *input*, not only a gate — required for the "work together" scoring criterion.

### 4.3 Fixer

**Inputs:** one `WorkItem` (either type) with `onAllowlist: true`, failure messages or issue detail, file content.
**Outputs:** branch + commit + `fixing` checkpoint.
**Behaviour:**

1. Check nightly cap: if `claimedTonight >= maxFixesPerNight`, do not claim; ledger entry `nightly_cap_reached`; item stays `detected` for tomorrow.
2. Claim item atomically (store CAS on status `detected → claimed`).
3. Create branch `ledgerline/<type>/<itemId>`.
4. Call Tirion headless with a type-specific prompt:

```bash
tirion --prompt "$(cat prompts/fixer-${type}.md)" --cwd <workdir> --non-interactive
```

`prompts/fixer-flaky_test.md` hard constraints:

```text
- Do NOT add .skip, .only, xit, xdescribe, or comment out the test.
- Do NOT remove or weaken assertions.
- Do NOT change test config or global setup.
- Only modify the target test file and its direct imports.
- If you cannot stabilise without violating constraints, reply "UNSTABLE" and make no changes.
```

`prompts/fixer-quality_issue.md` hard constraints:

```text
- Resolve the named SonarQube issue only.
- Do NOT change test behaviour or reduce assertion count.
- Only modify the flagged file and its direct imports.
- If resolving would change test behaviour, reply "UNSTABLE" and make no changes.
```

5. In `DRY_RUN` mode: run steps 2–4, log the would-be commit diff to the ledger, skip branch creation and commit. Status moves to a non-persisted `dry_run_complete` marker in the log only.
6. Commit with message `ledgerline: <type> <itemId>`.
7. Checkpoint `fixing` with `{ commitSha, branch, attempt }`.
8. Ledger entry `tirion_call` + `commit`.

### 4.4 Gatekeeper (separate agent, separate context)

**Inputs:** `WorkItem`, branch, commit sha.
**Outputs:** `stabilised`, `rejected`, or `queued_for_human` + reason.
**Behaviour:**

1. **Diff check (anti-suppression).** Compare commit diff against parent:
   - assertion count in target file must not decrease;
   - no added `.skip`, `.only`, `xit`, `xdescribe`, `it.todo`;
   - no changes outside target file and its direct imports.
   - If violated → `rejected`, ledger `anti_suppression_fail`, revert branch.
2. **Re-run verification** (flaky_test items only). Run the target test N times (default 10). Require 10/10 pass. Checkpoint after each run so a crash mid-verification resumes at the next run, not from run 1.
3. **SonarQube gate** (both item types). Push branch, wait for analysis (poll with backoff, timeout per `config/limits.json`). Read quality gate on the PR.
   - Gate fails → `rejected` with gate conditions; ledger `gate_fail`; send conditions back to Fixer for attempt 2 (max 2 attempts).
   - Gate passes → label PR `ledgerline:gate-green`, ledger `gate_pass`, status `stabilised`.
4. **Ratchet check (dual metric).** Compare `openFlakyCount` and `openSonarIssueCount` before/after. If either rises → ledger `ratchet_regressed` for that metric, revert branch, status `unresolved`.
5. **Attempts exhausted without resolution** on an item not clearly suppressing → status `queued_for_human` rather than silently `unresolved`, so the morning report has a real "needs you" bucket distinct from "gave up."
6. Never merge. PR stays open for human review.

**Independence:** Gatekeeper runs as a separate Omega agent with its own model context and its own tool allowlist (read-only on repo except for running tests and reverting its own branch). It cannot call Tirion.

### 4.5 Reporter

**Inputs:** store snapshot + all three ledgers.
**Outputs:** `reports/morning-YYYY-MM-DD.md` + Discord webhook.
**Sections:** Stabilised / Needs you (queued_for_human) / Still flaky / Still has issues / Ratchet (both metrics) / Spend / Nightly cap status / Honest note.

## 5. Tirion integration contract

```ts
// src/integrations/tirion.ts
export async function callTirion(opts: {
  prompt: string;
  cwd: string;
  timeoutMs?: number;
}): Promise<{ exitCode: number; stdout: string; stderr: string }>
```

- Invoke `tirion --prompt <file> --cwd <cwd> --non-interactive`.
- Capture exit code and output; write to ledger `detail`.
- **Never** let the Fixer call Tirion without the type-appropriate hard-constraints prompt.

## 6. SonarQube integration contract

```ts
// src/integrations/sonarqube.ts
export async function getQualityGate(projectKey: string, prNumber: number):
  Promise<{ status: 'OK' | 'ERROR' | 'NONE'; conditions: Array<{metric: string; actual: string; status: string}> }>

export async function listTestFileIssues(projectKey: string):
  Promise<Array<{ key: string; rule: string; severity: string; component: string; message: string }>>
```

- Uses `SONAR_TOKEN`, `SONAR_HOST_URL`, `SONAR_PROJECT_KEY`.
- Poll `GET /api/qualitygates/project_status?projectKey=...&pullRequest=<n>` with exponential backoff (2s → 30s, timeout from config).
- `listTestFileIssues` calls `GET /api/issues/search` filtered to test-file component paths; used by IssueCollector.
- If gate status is `NONE`, wait once more, then treat as `ERROR` with reason `analysis_timeout` and record it honestly in the report.

## 7. Omega usage

- **Durable run:** `DurableRunController` + `FileDurableRunStore`, store path `runs/checkpoints/`.
- **Scheduling:** `omega durable-task due-run` + `omega worker`; ticks every 20 minutes for the overnight window.
- **Checkpoints:** after every state transition (claim, tirion_call, commit, verify_run_i, gate_check, ratchet). Each checkpoint stores the full `WorkItem` record.
- **Crash resume:** on startup, load store, skip items in terminal states (`stabilised`, `unresolved`, `rejected`, `queued_for_human`), resume `fixing` items from last checkpoint (do not re-call Tirion if a commit already exists), resume `verifying` items from the last completed `verify_run_i`.
- **Worker invocation of Tirion:** supervised subprocess, kill on timeout, record exit.

## 8. Ledgers

- All ledgers append-only JSONL under `runs/`.
- `decisionLedger.append()` computes hash and writes atomically.
- `scripts/verify-ledger.ts` walks the file and asserts chain integrity; run in CI and in demo.
- `spendLedger` records per-attempt tokens and wall-clock.
- `ratchet` records before/after for both flaky count and SonarQube issue count, per accepted or rejected fix.

## 9. Crash recovery & idempotency rules

| Situation | Behaviour |
|---|---|
| Crash after claim, before Tirion | On resume: re-claim only if branch does not exist; else treat as in-progress. |
| Crash after commit, before verify | On resume: skip Tirion, jump to Gatekeeper diff check + verification. |
| Crash mid-verification (run 4 of 10) | On resume: continue from run 5; do not redo runs 1–4. |
| Crash after gate pass, before PR label | On resume: check PR label; if absent, apply label once. |
| Duplicate PR attempt | Before opening PR, search head branch; if exists, reuse. |
| Duplicate commit | Before commit, check `git log -1 --format=%s` for the ledgerline message on the branch. |
| Nightly cap reached mid-run | Persist `claimedTonight` counter in durable store so a restart doesn't reset the cap. |

## 10. Security

- `.env` never committed; `.env.example` lists `GITHUB_TOKEN`, `SONAR_TOKEN`, `SONAR_HOST_URL`, `SONAR_PROJECT_KEY`, `TIRION_API_KEY` (if required), `DISCORD_WEBHOOK_URL`.
- Tokens scoped to the sample repo only.
- No employer code. Sample repo is a purpose-built Node project with 3–5 seeded flaky tests and 2–3 real SonarQube issues in test code.
- SonarQube gate on `main` must be green; if SonarQube flags secrets, that fails the gate and the run stops.

## 11. Testing plan

- **Unit:** hash chain, ledger append, diff anti-suppression checks, flakiness score, allowlist matching.
- **Integration:** Runner detects a seeded flaky test; IssueCollector pulls a seeded SonarQube issue; Fixer calls a stub Tirion for each type; Gatekeeper accepts/rejects based on diff and gate.
- **Crash:** `scripts/crash-test.sh` sends SIGKILL at a configurable checkpoint, restarts, asserts no duplicate commit, no repeated verification runs, and nightly cap counter survives restart.
- **Ledger integrity:** `npm run verify-ledger`.
- **Clean clone:** README steps executed from scratch before submission.

## 12. Tirion build-time usage plan

This is scored at 25 points and cannot be satisfied by a filename alone. Concretely generate the following *through logged Tirion sessions*, not by hand:

- Initial agent scaffolding (`src/agents/*.ts` skeletons, interfaces).
- `decisionLedger.ts` hash-chain implementation.
- `diff.ts` anti-suppression checker.
- Vitest JSON-reporter parser in `testRunner.ts`.
- Test suite for the above.

Log every session in `docs/tirion-build-log.md` as:

```text
## 2026-12-20 14:32 IST — decisionLedger.ts
Prompt: "Implement a hash-chained append-only JSONL ledger..."
Generated: src/ledger/decisionLedger.ts (initial), tests/decisionLedger.test.ts
Manual edits after: renamed `entry` -> `body` for clarity
```

If, honestly, less than half the core logic ends up Tirion-generated, say so in the README rather than overstating it — an inflated claim that a judge spot-checks against git blame costs more credibility than an honest partial claim.
