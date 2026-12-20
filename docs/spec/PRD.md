# Ledgerline — PRD

**Tagline:** *Omega agents run your test suite overnight, find flaky tests statistically, fix flagged SonarQube issues in test code, have Tirion stabilise both, and only open a PR when repeated runs and the SonarQube gate pass.*

One name, everywhere: **Ledgerline**. Repo, branches, demo captions, socials — all Ledgerline. Do not alternate with any other product name.

---

## 1. Vision

A team of durable AI agents that finds flaky tests and quality issues in test code while you sleep, fixes what's safe to fix, and hands you a morning report that tells the truth about what it could not fix.

## 2. Problem

Flaky tests are a silent tax: they fail CI randomly, train developers to blindly re-run jobs, and hide real bugs. Existing tools detect flakiness but don't fix it, and generic coding agents can't be trusted to fix it unattended — they "fix" flakiness by deleting assertions or skipping tests. Nobody trusts an overnight agent that edits test code without proof of what it did and why.

## 3. Target user

- Platform / DevEx engineers who own CI health.
- Team leads who see red builds and don't know whether to trust them.
- Developers who have ever hit "re-run failed jobs" and hoped.

## 4. Solution

An Omega-powered agent crew with four roles. **Work items come from two sources, not one** — this is the part that makes the Omega↔Tirion↔SonarQube loop bidirectional rather than a one-way gate:

| Source | Detector | Example work item |
|---|---|---|
| **Flakiness** | Runner runs the suite N times, computes pass/fail inconsistency | Test `retries on 429` passes 7/10 |
| **SonarQube issues in test code** | IssueCollector pulls open SonarQube issues scoped to test files via the Web API | Duplicated assertion block, test file code smell |

Both feed the same pipeline:

| Agent | Responsibility |
|---|---|
| **Runner** | Runs the suite N times (flakiness detection) *and* pulls open SonarQube issues on test files (IssueCollector sub-component). Emits work items of type `flaky_test` or `quality_issue`. |
| **Fixer** | Claims one work item, calls Tirion headless (`tirion --prompt`) with a prompt tailored to the item type, to stabilise or resolve it. Commits on a per-item branch. |
| **Gatekeeper** | Independent agent, separate process and model context. For `flaky_test` items: re-runs the target test N times. For both item types: re-pushes and reads the SonarQube quality gate on the PR. Accepts, rejects, or queues for human. |
| **Reporter** | Writes the morning report and ledger summary, including the SonarQube issue count before/after. |

**Why this matters for scoring:** the "how well the two tools work together" criterion asks for *Omega reads SonarQube issues → hands to Tirion → SonarQube gates the change → failures go back to Tirion → nothing merges until gate passes*. A gate-only design (SonarQube appearing solely at the end) does not satisfy that loop — SonarQube has to be a work-item source too. That's why IssueCollector exists.

**Safety controls** (make a real team willing to leave this running):
- **Safe-issue allowlist** — only SonarQube rule keys / flakiness patterns on an explicit allowlist (`config/allowlist.json`) are auto-fixed overnight. Anything else is queued for human review, not attempted.
- **Max changes per night** — hard cap (`MAX_FIXES_PER_NIGHT`, default 8). Once reached, Runner keeps detecting but stops claiming new work; this is logged and surfaced in the report.
- **Dry-run mode** — `DRY_RUN=true` runs the full pipeline (detect → Tirion call → verify) but opens no branch and no PR; it logs what it *would* have done. Used for the Dec 19 rehearsal run and for any future verification without touching the repo.
- **No auto-merge** — PRs are opened and labelled, never merged.

## 5. Core requirements (P0)

1. **Qualification gates** — public repo, README, `.env.example`, SonarQube Cloud project, green main gate, 6-hour unattended run log, reproducible pull-the-plug test, ≤3 min demo, feedback form, social posts.
2. **Best-tier integration loop** — every test-code change goes through Tirion; the SonarQube gate is the final authority; nothing is marked ready until the gate passes; SonarQube issues are also a work-item *input*, not only a gate.
3. **Flakiness detection** — a test is flaky if it passes and fails across N runs (default N=10) with the same code.
4. **Stabilisation, not suppression** — the Fixer may not skip, delete, or weaken assertions. The Gatekeeper rejects any fix that reduces assertion count or adds `.skip` / `.only` / `xit` / `xdescribe`.
5. **Independent Gatekeeper** — separate agent, separate process invocation, separate model context from the Fixer, read-only tool allowlist except for running tests and reverting its own branch.
6. **Crash-safe** — checkpoints after every step; restart resumes without repeating completed verification runs or re-calling Tirion.
7. **No auto-merge** — PRs are opened and labelled, never merged.
8. **Honest morning report** — admits what failed and what needs a human; reports both flaky-count and SonarQube-issue-count trends.

## 6. Differentiators (P0)

| Differentiator | Why it matters | Where judges see it |
|---|---|---|
| **Hash-chained decision ledger** | Every decision (claim, fix, reject, retry, pass) is a JSONL entry whose `prevHash` chains to the previous entry. Tampering or a gap is visible. | `runs/ledger.jsonl`, README, morning report |
| **Spend ledger** | Per-run, per-item, per-attempt token and wall-clock spend. Honest numbers, no fake dollar figures. | `runs/spend.jsonl`, morning report |
| **Ratchet rule (dual metric)** | Open flaky-test count *and* open SonarQube-issue count may never rise across the run. If a fix regresses either, the Gatekeeper reverts and records a ratchet event. | `runs/ratchet.jsonl`, morning report |
| **Gate-rejects-then-recovers beat** | The headline demo: Gatekeeper rejects Fixer's first attempt, Fixer retries with the rejection reason, second attempt passes. | Demo video, `runs/ledger.jsonl` |
| **Dry-run + allowlist + nightly cap** | Proves this is something a real team could trust unattended, not a demo stunt. | `config/allowlist.json`, `config/limits.json`, morning report |

## 7. Scoring alignment (honest version — what still needs proof, not just a claim)

| Criterion | Points | What's actually required | Current status / what to verify |
|---|---:|---|---|
| **Tirion + SonarQube** | 25 | Tirion builds *most of the codebase*, not just runtime fixes. SonarQube issues are real work items, count visibly drops, gate is green on real code. | Needs a concrete `docs/tirion-build-log.md` with timestamped sessions showing scaffolding, ledger code, diff-checker, parser all generated via Tirion — not just mentioned. IssueCollector must actually exist in code. |
| **Omega** | 25 | Four agents, clear handoffs, durable checkpoints, crash test proves no repeated work after restart, readable 6-hour log. | Build this exactly as specced; the crash test script is the proof artifact. |
| **Work together** | 20 | The full bidirectional loop: Omega reads SonarQube issues → Tirion fixes → SonarQube gates → failures loop back → nothing merges until green. | Only satisfied once IssueCollector feeds real work items — a gate-only design under-scores here regardless of polish elsewhere. |
| **Real team** | 20 | Allowlist, nightly cap, no auto-merge, dry-run mode, honest report. | Allowlist, cap, and dry-run are new in this revision — implement all three, not just the two already covered (no-auto-merge, honest report). |
| **Demo** | 10 | ≤3:00, both tools visible, pull-the-plug test shown. | Storyboard needs real buffer, not an exact 3:00 run time. |

## 8. Non-goals

- No web dashboard. No chat UI. Logs and morning report are the interface.
- No fixing production code. Test code only.
- No new test generation. Stabilise existing tests / resolve existing SonarQube issues only.
- No major test framework migrations.
- No support for more than one repo per run.

## 9. Constraints

- Node.js 22.18+.
- Omega (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`).
- Tirion CLI headless mode.
- SonarQube Cloud free tier.
- Deadline: **Dec 23, 11:59 PM IST**.
- 6-hour unattended run: **no touching** — answering an agent counts as touching.
- No employer code, data, or secrets. Sample repo only.

## 10. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Judges score "work together" against the literal loop and find only a one-way gate | IssueCollector makes SonarQube a work-item source, closing the loop for real. |
| Judges check if Tirion built the project or just got called at runtime | Concrete, timestamped `docs/tirion-build-log.md`; most core files generated through logged Tirion sessions. |
| Fixer "fixes" by suppressing | Gatekeeper diff check: assertion count must not drop, no `.skip`/`.only`/`xit` added. Reject and record. |
| Crew opens unbounded PRs overnight, looks reckless to a "real team" reviewer | `MAX_FIXES_PER_NIGHT` cap + allowlist + dry-run mode. |
| Flaky tests / issues too deterministic in sample repo | Seed 3–5 deliberately flaky tests (timing, order, randomness-dependent) and 2–3 real SonarQube issues in test files. |
| 6-hour run fails on first attempt | Run the real 6-hour qualifying window tonight (Dec 20) — there is no spare night left for a pure rehearsal. |
| Demo overruns 3 minutes | Build in ~20s of buffer against the 3:00 cap; don't storyboard to the exact limit. |

## 11. Success metrics (definition of done)

- [ ] Public repo created during hackathon, named consistently (Ledgerline).
- [ ] README explains crew, dual work-item loop, how to run, crash test.
- [ ] `.env.example` present, no secrets committed.
- [ ] SonarQube Cloud project linked, main gate green on real code.
- [ ] `runs/ledger.jsonl` shows a 6-hour window with chained hashes.
- [ ] `runs/spend.jsonl` shows per-item spend.
- [ ] `runs/ratchet.jsonl` shows at least one event for *each* metric (flaky count, issue count).
- [ ] Pull-the-plug test reproducible with one command; log shows `resumed` and no repeated completed verification or duplicate Tirion call.
- [ ] At least one gate-reject → retry → pass cycle in the ledger.
- [ ] At least one `quality_issue`-type item resolved end-to-end (proves the SonarQube-as-input loop).
- [ ] Allowlist, nightly cap, and dry-run mode all present and demonstrated.
- [ ] `docs/tirion-build-log.md` shows Tirion used to generate core files, with timestamps.
- [ ] Demo ≤ 3:00, with buffer.
- [ ] Feedback form submitted.
- [ ] X and LinkedIn posts live before deadline.
- [ ] Omega starred.
- [ ] Every team member registered.

## 12. Timeline (corrected — Dec 19 is already past)

| Day | Goal |
|---|---|
| **Dec 20 (today)** | Repo, SonarQube project, sample repo with seeded flakes + real test-code SonarQube issues, Tirion + Omega wired, all four agents + IssueCollector at MVP, allowlist/cap/dry-run stubbed in. Start the real 6-hour qualifying run tonight — there's no night left for a separate rehearsal. |
| **Dec 21** | Ledgers (dual ratchet), anti-suppression check, crash test, morning report, `docs/tirion-build-log.md` filled in. Fix whatever last night's run exposed. |
| **Dec 22** | Record demo, clean-clone test, feedback form, socials. Submit same day if possible. |
| **Dec 23** | Hard deadline 11:59 PM IST. Buffer only — no new features. |
