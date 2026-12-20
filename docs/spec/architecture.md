# Ledgerline — Architecture

## 1. System context

```text
┌──────────────────────────────────────────────────────────────┐
│  Sample repo (public, forked)                                │
│  - 3–5 seeded flaky tests                                    │
│  - 2–3 real SonarQube issues in test code                    │
│  - SonarQube Cloud project, main gate green                  │
└──────────────────────────────────────────────────────────────┘
              │                                   │
              ▼                                   ▼
┌──────────────────────────┐        ┌──────────────────────────┐
│  Omega durable run       │        │  GitHub + SonarQube      │
│  - schedule ticks        │◄──────►│  - branches, PRs         │
│  - checkpoints to disk   │        │  - quality gate API      │
│                          │        │  - issue search API      │
└──────────────────────────┘        └──────────────────────────┘
              │                                   ▲
              ▼                                   │ issues read as work items
┌──────────────────────────────────────────────────────────────┐
│  Agent crew (Omega)                                          │
│                                                              │
│   Runner ──┐                                                │
│             ├──► Fixer ──► Gatekeeper ──► Reporter            │
│ IssueCollector┘      │            │             │             │
│      │               │            │             │             │
│      └───────────────┴────────────┴─────────────┴──► ledgers  │
│                                                              │
│   Fixer ──► Tirion CLI (headless)                            │
│   Gatekeeper ──► test runner + SonarQube API                  │
└──────────────────────────────────────────────────────────────┘
              │
              ▼
┌──────────────────────────┐        ┌──────────────────────────┐
│  runs/ (JSONL + ckpts)   │        │  Discord webhook         │
│  ledger, spend, ratchet  │        │  morning report          │
│  (dual metric)           │        │                          │
└──────────────────────────┘        └──────────────────────────┘
```

Note the loop is now closed on both sides: SonarQube feeds work items in (via IssueCollector) and gates every change out (via Gatekeeper). This is what the "how well the two tools work together" criterion is actually asking for — a gate alone is a one-way relationship.

## 2. Work item state machine

Applies identically to `flaky_test` and `quality_issue` items.

```text
                    ┌───────────┐
                    │  detected │◄──────── (Runner / IssueCollector)
                    └─────┬─────┘
                          │ onAllowlist? ──No──► queued_for_human (never claimed)
                          │ Yes
                          │ nightly cap not reached? ──No──► stays detected (tomorrow)
                          │ Yes
                          │ claim (CAS)
                          ▼
                    ┌───────────┐
                    │  claimed  │
                    └─────┬─────┘
                          │ Tirion call + commit (or dry-run log)
                          ▼
                    ┌───────────┐
                    │  fixing   │
                    └─────┬─────┘
                          │ Gatekeeper picks up
                          ▼
                    ┌───────────┐
                    │ verifying │
                    └─┬─────┬───┘
        anti-suppression │     │ verification + gate pass
        or gate FAIL     │     │ + ratchet held (both metrics)
                          │     ▼
                          │  ┌────────────┐
                          │  │ stabilised │
                          │  └────────────┘
                          │
                          ▼ (retry, attempts < 2)
                    ┌───────────┐
                    │  fixing   │  (with rejection reason in prompt)
                    └───────────┘
                          │
                          │ attempts == 2, still failing
                          ▼
              ┌────────────────┐        ┌──────────┐
              │ unresolved /   │        │ rejected │ (anti-suppression
              │ queued_for_    │        └──────────┘  or ratchet regression)
              │ human          │
              └────────────────┘
```

Terminal states: `stabilised`, `unresolved`, `rejected`, `queued_for_human`. All four are skipped on resume.

## 3. Happy path sequence

```text
Omega tick
  │
  ├─► Runner: run tests N times, detect flaky item F1
  │     └─ checkpoint(runner.cursor); ledger: detected F1
  │
  ├─► IssueCollector: pull SonarQube issues on test files, detect item Q1
  │     └─ checkpoint(issueCollector.cursor); ledger: detected Q1
  │
  ├─► Fixer: nightly cap check OK → claim F1
  │     ├─ create branch ledgerline/flaky_test/F1
  │     ├─ call Tirion (hard-constraints prompt, flaky variant)
  │     ├─ commit
  │     └─ checkpoint(fixing, commitSha)
  │
  ├─► Gatekeeper: verify F1
  │     ├─ diff anti-suppression check → OK
  │     ├─ re-run test 10× → 10/10 pass (checkpoint each run)
  │     ├─ push branch, poll SonarQube → gate OK
  │     ├─ ratchet: openFlaky 5 → 4 (held), openSonarIssues unchanged (held)
  │     └─ label PR gate-green, status stabilised
  │
  └─► Reporter: append to morning report (both metrics)
```

## 4. Failure + retry sequence (headline demo beat)

```text
Gatekeeper verifies attempt 1 (item F1)
  │
  ├─ diff anti-suppression → OK
  ├─ re-run test 10× → 9/10 pass → FAIL
  ├─ ledger: gate_fail (attempt 1, reason: 1/10 still flaky)
  ├─ revert branch to parent
  └─ emit retry → Fixer with failure reason

Fixer attempt 2
  ├─ new branch ledgerline/flaky_test/F1-attempt-2
  ├─ Tirion prompt includes "attempt 1 failed: 1/10 still flaky, failure message: <...>"
  ├─ commit
  └─ checkpoint

Gatekeeper verifies attempt 2
  ├─ diff anti-suppression → OK
  ├─ re-run 10× → 10/10 pass
  ├─ SonarQube gate → OK
  ├─ ratchet held
  └─ label PR gate-green, status stabilised
```

## 5. Quality-issue sequence (proves the bidirectional loop)

```text
IssueCollector detects Q1 (SonarQube rule typescript:S5863 in test file)
  │
  ├─ onAllowlist check against config/allowlist.json → true
  │
Fixer claims Q1
  ├─ branch ledgerline/quality_issue/Q1
  ├─ Tirion prompt (quality_issue variant, names rule + message)
  ├─ commit
  └─ checkpoint

Gatekeeper verifies Q1
  ├─ diff anti-suppression → OK (no assertion count change)
  ├─ push branch, poll SonarQube → issue Q1 resolved, gate OK
  ├─ ratchet: openSonarIssues 6 → 5 (held)
  └─ label PR gate-green, status stabilised
```

This is the sequence to show on screen as direct evidence against the "work together" criterion — it's the half of the loop a gate-only design can't produce.

## 6. Crash + resume sequence (pull-the-plug test)

```text
Run in progress:
  ... F1 stabilised ...
  ... F2 claimed, commit made, verification run 6 of 10 ...

SIGKILL sent to worker
  │
  ├─ checkpoints on disk:
  │    - F1: status stabilised
  │    - F2: status verifying, verify_runs_completed: 6
  │    - claimedTonight counter: 3 (nightly cap state)
  │
Restart:
  ├─ load store
  ├─ skip F1 (terminal)
  ├─ F2: status verifying → resume verification at run 7
  │     (do NOT re-call Tirion; commit already exists)
  ├─ claimedTonight restored to 3, not reset to 0
  ├─ ledger: resumed F2 at verify_run 7
  └─ continue to gate check
```

`scripts/crash-test.sh` sends SIGKILL at a configurable step, restarts the worker, then greps the ledger for `resumed` and asserts:
- no second `tirion_call` for F2,
- no `verify_run` index ≤ 6 after resume,
- one PR for F2, not two,
- nightly cap counter unchanged by the restart itself.

## 7. Checkpoint model

```ts
type Checkpoint = {
  workItemId: string;
  step: 'claim' | 'tirion_call' | 'commit' | 'verify_run' | 'gate_check' | 'ratchet' | 'terminal';
  data: WorkItem;
  stepIndex?: number;   // for verify_run
  ts: string;
};
```

Stored under `runs/checkpoints/<workItemId>/<seq>.json`. Latest wins on load. Omega's `FileDurableRunStore` holds the run-level cursor and the nightly-cap counter; per-item checkpoints are plain files so the crash test is inspectable by hand.

## 8. Ledger integrity

```text
runs/ledger.jsonl
  entry 0: {seq:0, ..., prevHash:"000...0", hash:H0}
  entry 1: {seq:1, ..., prevHash:H0,       hash:H1}
  entry 2: {seq:2, ..., prevHash:H1,       hash:H2}
  ...
```

`scripts/verify-ledger.ts` recomputes each hash from `prevHash + canonicalJson(body)` and exits non-zero on any break. Run in CI and shown once in the demo.

## 9. Directory of runtime artefacts

```text
runs/
├── ledger.jsonl            # hash-chained decisions (all agents, both item types)
├── spend.jsonl             # tokens + wall-clock per attempt
├── ratchet.jsonl           # flaky count + sonar issue count, before/after per decision
├── checkpoints/
│   └── <workItemId>/
│       ├── 0001-claim.json
│       ├── 0002-tirion.json
│       ├── 0003-commit.json
│       ├── 0004-verify-1.json
│       └── ...
├── reports/
│   └── morning-YYYY-MM-DD.md
└── README.md               # how to read the artefacts
```

## 10. Deployment model

- Single worker process, single repo, single SonarQube project.
- Scheduled ticks every 20 minutes over the 6-hour window.
- Worker runs on the developer's machine or a small VM; no cloud infra required.
- Discord webhook for the morning report; no other outbound calls except GitHub, SonarQube, and Tirion.

## 11. Demo storyboard (≤3:00, with buffer — do not storyboard to exactly 3:00)

| Time | Beat | What is on screen |
|---|---|---|
| 0:00–0:12 | Problem | A flaky test failing intermittently in CI; "re-run failed jobs" button. |
| 0:12–0:24 | Architecture | Four-agent diagram + IssueCollector; one sentence per agent, said fast. |
| 0:24–0:45 | Tirion builds | `docs/tirion-build-log.md` scroll; caption "Built with Tirion" over real generated files. |
| 0:45–1:05 | Runner + IssueCollector detect | `runs/ledger.jsonl`: `detected F1` (flaky) and `detected Q1` (SonarQube issue) side by side. |
| 1:05–1:40 | **Gate rejects → Fixer recovers → Gate passes** | Ledger lines: `gate_fail attempt 1` → `retry` → `gate_pass attempt 2`. Headline beat. |
| 1:40–2:00 | **Quality-issue loop** | Q1 resolved end-to-end — direct proof SonarQube feeds work in, not just gates out. |
| 2:00–2:30 | **Crash test** | `scripts/crash-test.sh`; ledger shows `resumed F2 at verify_run 7`; no duplicate `tirion_call`. |
| 2:30–2:45 | Ledgers + morning report | `verify-ledger` passes; morning report with an honest "needs you" section. |
| 2:45–2:55 | End card | Repo URL + SonarQube project URL. |
| 2:55–3:00 | Buffer | — |

## 12. Failure modes and what the crew does

| Failure | Crew behaviour | Visible where |
|---|---|---|
| Tirion returns `UNSTABLE` | Fixer makes no commit; status `unresolved`; ledger `fixer_declined` | ledger + report |
| Fixer suppresses assertions | Gatekeeper rejects on diff check; revert; ledger `anti_suppression_fail` | ledger + report |
| Item still unresolved after attempt 2 | Status `queued_for_human` (not silently `unresolved`); branch reverted | report "Needs you" |
| SonarQube analysis times out | Gate treated as `ERROR`; ledger `analysis_timeout`; `queued_for_human` | report "Needs you" |
| Ratchet would regress (either metric) | Branch reverted; ledger `ratchet_regressed` with the metric named | report "Ratchet" |
| Nightly cap reached | No new claims; item stays `detected`; ledger `nightly_cap_reached` | report "Nightly cap" |
| Item not on allowlist | Never claimed; status `queued_for_human` from detection | report "Needs you" |
| Worker killed | Resume from checkpoint; ledger `resumed` | ledger |
| GitHub rate limit | Backoff + retry; if still failing, stop run, write report honestly | report |
