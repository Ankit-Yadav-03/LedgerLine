# Ledgerline

> Omega agents run your test suite overnight, find flaky tests statistically, fix flagged SonarQube issues in test code, have Tirion stabilise both, and only open a PR when repeated runs and the SonarQube gate pass.

Flaky tests train developers to press "re-run failed jobs". Generic coding agents "fix" flakiness by deleting assertions or skipping tests, so nobody trusts them unattended. Ledgerline is built so that you can: every decision is hash-chained, every fix is re-run and gated by something that is not the agent that wrote it, and the morning report says what it could **not** fix.

## The crew

Work items come from **two sources**, which is what makes the SonarQube loop bidirectional instead of a one-way gate:

| Source | Detector | Example |
|---|---|---|
| Flakiness | **Runner** runs each test file N times (default 10) and flags tests that both pass and fail | `retries on 429` passes 7/10 |
| SonarQube | **IssueCollector** pulls open issues on test files via the Web API | `typescript:S1764` in `tests/math.test.ts` |

```text
Runner ──┐
         ├─► Fixer ──► Gatekeeper ──► Reporter        every step ─► checkpoint ─► hash-chained ledger
IssueCollector ┘   │          │
                   │          └─ separate OS process; no import path to Tirion or the Fixer
                   └─ Tirion CLI (headless), always with the item type's hard-constraints prompt
```

| Agent | Does |
|---|---|
| Runner / IssueCollector | Detect and persist work items. Anything not on `config/allowlist.json` is parked as `queued_for_human` and can never be claimed. |
| Fixer | Claims one item (compare-and-set), calls Tirion with the type-specific constraints prompt, commits on `ledgerline/<type>/<id>`. At most 2 attempts; attempt 2 gets the rejection reason. |
| Gatekeeper | **1.** anti-suppression diff check (assertion count may not drop; no `.skip/.only/xit/xdescribe/fit`; only the target file and its direct imports; no config or setup files) → **2.** re-runs the target test N times, all must pass → **3.** pushes, opens the PR, polls the SonarQube quality gate (for quality issues, also confirms the issue is gone) → **4.** dual ratchet → **5.** only then labels the PR `gate-green`. |
| Reporter | `runs/reports/morning-YYYY-MM-DD.md` + Discord webhook. |

**Dual ratchet:** the open flaky-test count *and* the open SonarQube-issue count may never rise across a fix. If either would, the branch is reverted, the PR closed, and a `ratchet_regressed` event names the metric.

**Never merges.** There is no merge call anywhere in `src/` (a test greps for it). PRs are opened and labelled; a human merges.

## Safety controls

| Control | How |
|---|---|
| Allowlist | `config/allowlist.json`: flaky patterns (`timing`, `order-dependent`, `randomness`) and SonarQube rule keys. Everything else is never attempted. |
| Nightly cap | `MAX_FIXES_PER_NIGHT` (default 8). At the cap, detection continues but nothing new is claimed; logged once and shown in the report. The counter survives a restart. |
| Dry run | `DRY_RUN=true`: full pipeline (detect → Tirion → anti-suppression → N verification runs) with **no branch, commit, push or PR** and no status change. Logs the would-be diff. |
| No auto-merge | See above. |

## Quick start

> **POSIX only.** Process-group handling and shell quoting assume Linux or macOS. On Windows use WSL2 or a small Linux VM. This is untested on Windows.

Requirements: Node.js **22.18+**, `git`, the **Tirion CLI** with headless mode, a GitHub token scoped to the sample repo, a SonarQube Cloud project.

```bash
npm install
cp .env.example .env            # fill in the values; never commit .env

# 1. Create the sample repo: 4 flaky tests (randomness x2, timing, test order) + 2 test-code SonarQube issues
npm run seed-flakes -- ../sample-repo
#    push it to a public GitHub repo, import it into SonarQube Cloud (the workflow + properties file are included),
#    let the first analysis finish, then set TARGET_REPO_PATH / GITHUB_REPO / SONAR_PROJECT_KEY in .env

# 2. Rehearse without touching the repo
DRY_RUN=true npm run ledgerline -- --once

# 3. The real run: one tick immediately, then every 20 min for 6 h, then the report
npm run ledgerline 2>&1 | tee runs/worker.log
```

| Command | What it does |
|---|---|
| `npm run ledgerline` | The whole window (`WINDOW_HOURS`, a tick every `TICK_MINUTES`), then the report |
| `npm run ledgerline -- --once` | One tick, then the report |
| `npm run ledgerline -- --report` | Just write the report and notify Discord |
| `npm run verify-ledger` | Recompute the hash chain; exit 1 on any break |
| `npm run crash-test` | The pull-the-plug test (below) |
| `npm test` / `npm run typecheck` | Unit tests / types |

Configuration lives in `.env` (see `.env.example`) and `config/*.json`. Environment variables override the JSON.

## The pull-the-plug test

```bash
npm run crash-test            # KILL_AT_RUN=3 npm run crash-test to change the kill point
```

Seeds a sample repo, starts mock GitHub/SonarQube services and a stand-in for Tirion, runs the real worker, waits for a checkpoint at verification run 6, **SIGKILLs the worker and the Gatekeeper process it spawned**, restarts the same command, and asserts from the ledger, checkpoints and the Tirion process log that:

- the ledger shows `resumed` for the item with `nextVerifyRun: 7`
- no `verify_run` index ≤ 6 is repeated; runs 1–10 each appear exactly once
- Tirion is not started a second time for any recorded attempt
- exactly one PR exists per branch
- the nightly-cap counter after the restart equals the counter at the kill
- the hash chain is intact, every item reaches a terminal state, and the gate-rejects → retry → gate-passes beat occurred

It has passed at kill points 3, 6 and 9. What makes this work: every transition is written as a checkpoint (`runs/checkpoints/<item>/<seq>-<step>.json`, atomic rename + fsync) *before* its ledger entry; the ledger entry carries the checkpoint's filename, so a ledger entry lost between the two is detected on restart and repaired visibly (`ledger_repair`); a half-written ledger line is reported by `verify` and dropped explicitly by `recover()`.

## Artefacts

| Path | |
|---|---|
| `runs/ledger.jsonl` | Hash-chained decisions: `hash = sha256(prevHash + canonicalJson(body))` |
| `runs/spend.jsonl` | Wall-clock per attempt (and tokens if a tool reports them; none do today) |
| `runs/ratchet.jsonl` | Both metrics, before/after, per decision |
| `runs/checkpoints/` | Per-item checkpoints, plus Omega's run store in `_run.json` |
| `runs/reports/` | Morning reports |
| `docs/tirion-build-log.md` | Which files Tirion generated, and which it did not |
| `docs/spec/` | PRD, architecture and technical spec this was built from |

## How Omega is used (read this before judging "Omega")

Run-level state (the Runner's cursor, the nightly-cap counter, tick checkpoints) is stored in Omega's `FileDurableRunStore` (`@future-agi/omega-core`) and resumed by run id after a crash. The crew itself is deterministic and makes no model calls, so Omega's agent runtime (`DurableRunController`) and its scheduler are **not** used; the 20-minute cadence is a small loop in `src/omega/schedule.ts`.

## What is verified and what is not

| Automated coverage and observed status | Not verified: check before relying on it |
|---|---|
| 189 unit/integration tests are present, covering ledger tamper detection, torn-tail recovery, cross-process locks, Fixer/Gatekeeper phases and resume points, caps, dry run, no-merge and no-Tirion-import guards. On this Windows machine, 180 passed and 9 failed; the failures include subprocess/shell spawning, path/line-ending behavior and a timezone-sensitive date expectation. | **A clean full-suite pass on the supported POSIX environment.** The README's Linux/macOS path is the supported path; Windows is untested. Also **the real Tirion CLI**: only a stand-in (`tests/fixtures/fake-tirion.mjs`, which knows only the seeded repo) has been used for runtime integration. |
| End-to-end crash test against real Vitest runs, real git, a local origin remote | **Real GitHub and SonarQube Cloud.** The mock evaluates two rules by regex. Check: the gate/issue API shapes, that rule keys `typescript:S1764` and `typescript:S5863` fire on the seeded files, and that a PR analysis exists when the poll starts (CI workflow included). |
| `-t` name filtering against Vitest 5 (a real bug the crash test caught) | **SonarQube PR semantics.** Issue resolution and "new issue" counts compare `rule|file|message` multisets between main and the PR, so they hold whether the PR lists all issues in changed files or only new-code ones. If it lists only new-code issues, an unchanged-but-unfixed issue looks "resolved"; the gate is the backstop. |
| DRY_RUN creates no branch, commit, PR or status change | **Windows.** Untested. |
|  | **A real 6-hour run.** Not done. |

## Known limits (by design, stated honestly)

- **10/10 passing re-runs is evidence, not proof.** A test failing 10% of runs passes 10 in a row 35% of the time. The morning report computes this for the flakiest fix. Review the diffs.
- **Deleting the newest ledger entries leaves a valid chain.** Keep the head hash from an earlier report to detect truncation.
- **Token spend is not recorded**: the Tirion CLI contract defines no usage output. Spend is wall-clock only.
- Flaky-pattern classification is a keyword heuristic over the failure messages and the test's own source (`classifyFlakyPattern`). Wrong guesses fall to `queued_for_human`, the safe side.
- The anti-suppression check counts assertions and suppression markers; it cannot judge whether an assertion was *weakened* (`toBe(3)` → `toBeDefined()`). The human PR review is the backstop.

## Layout

```text
src/agents/        runner, issueCollector, fixer, gatekeeper (own process), reporter
src/integrations/  tirion, sonarqube, github (+ git), testRunner
src/ledger/        decisionLedger (hash chain), spendLedger, ratchet
src/state/         checkpoints, store (Omega FileDurableRunStore)
src/omega/         run (tick + recovery), schedule
prompts/           fixer-flaky_test.md, fixer-quality_issue.md  (hard constraints, verbatim)
scripts/           crash-test.sh, seed-flakes.sh, verify-ledger.ts
tests/             unit + integration tests; fixtures/ holds the Tirion stand-in and mock services
```

Built with Tirion: see `docs/tirion-build-log.md` for exactly which parts. The repository is licensed under MIT; see `LICENSE`.
