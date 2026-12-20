# Night Shift plan of action

Based on the [official Night Shift page](https://www.wemakedevs.org/hackathons/nightshift), its [rules](https://www.wemakedevs.org/hackathons/nightshift/rules), and [schedule](https://www.wemakedevs.org/hackathons/nightshift/schedule). Checked 2026-12-20 (IST).

There is no reliable way to guarantee a win. This plan targets every eligibility gate first, then the largest scoring opportunities and the two bonus prizes. The submission deadline is **2026-12-23 23:59 IST**.

## Official judging scorecard

| Criterion | Points | What judges look for |
|---|---:|---|
| Tirion + SonarQube | 25 | Tirion central to building it; visible real SonarQube issues found and fixed; main quality gate passes on substantial code. |
| Omega | 25 | Clear agent roles and handoffs; durable saved progress; restart does not repeat completed work; readable unattended-run log. |
| Tools working together | 20 | Strongest path: Omega reads SonarQube issues, sends changes through Tirion, SonarQube gates them, and failures feed another fix attempt. Tie-break uses this score. |
| Real-team trust | 20 | A real developer chore, safe and auditable changes, human review, useful reporting. |
| Demo | 10 | Three minutes or less, clearly showing both tools and the pull-the-plug recovery test. |

## Eligibility gates

- Public repository with an open-source license, README, and no committed secrets.
- Built with Tirion; repo connected to SonarQube; event quality gate passes on main without weakening it.
- Agents run on Omega unattended for at least six continuous hours during the event, with timestamped evidence.
- Demonstrable kill and restart mid-job; resume from saved progress without repeating completed work.
- Demo video is at most three minutes; feedback form is submitted.
- No fake logs, staged demo, or recycled project. All code, agents, and SonarQube project must be created during the event.

## Ordered checklist

Status convention: checked boxes are completed with local evidence. Unchecked tasks remain open; any `Blocked` note states what prevents completion.

### 1. Close qualification blockers

- [x] Add an open-source license to the repository (MIT).
- [ ] Confirm the repository is public, event-created, and all teammates are registered; record repo URL here or in submission notes. **Partial:** `origin` is configured as `https://github.com/Ankit-Yadav-03/LedgerLine.git`, and `main` tracks `origin/main`; public visibility, event-created status, and registrations still need confirmation.
- [ ] Connect the real repo to SonarQube Cloud and capture the project URL plus a passing main-branch quality gate. **Blocked:** no `SONAR_TOKEN`, project key, or remote is configured.
- [x] Confirm no secrets are tracked; keep credentials only in local environment variables. **Evidence:** `.env` is absent and ignored, no `.env` is tracked, and `.env.example` contains blank credentials/placeholders. A source scan's matches were code/test fixtures, not credential values.
- [ ] Complete Tirion build sessions on real project files and update `docs/tirion-build-log.md` with genuine timestamps, prompts, and generated files. **Blocked:** an approved session was attempted but made no tool calls: the default Copilot model was unsupported, and available Google model `gemini-4-neon` returned `RESOURCE_EXHAUSTED` with a zero free-tier quota. No files were generated. Resume only after Google quota is available or an alternate provider is explicitly authorized.
- [ ] Run Omega unattended for six continuous hours; preserve authentic timestamped logs and a report. **Blocked:** no target repository or Sonar/GitHub credentials are configured. No qualifying run has occurred.
- [ ] Run the real pull-the-plug test mid-job and preserve evidence of resume without repeated completed steps. **Blocked:** the crash script requires Bash/`setsid`; this Windows environment's WSL launcher is denied and has no `/bin/bash`. The check was not run.
- [ ] Record a <=3-minute demo showing Tirion, Omega agents, the real tool loop, and crash recovery. **Blocked:** those live evidence beats do not exist yet; do not stage or fabricate them.
- [ ] Submit the feedback form before the deadline. **Blocked:** no registered participant/event submission session is available in this workspace.

### 2. Maximize scored evidence

- [x] Verify README and demo storyboard accurately describe Runner + SonarQube IssueCollector as work sources, Tirion as fixer, and SonarQube as the final gate. Updated the stale license line, recorded the Windows test limitation, and labeled the storyboard as a plan pending real evidence. **Finding:** current Omega use is a durable run store; the README openly states the crew does not use Omega's agent runtime. This is a material eligibility/scoring gap, not proof that Omega agents ran.
- [ ] Produce one real quality-issue item end-to-end and show its SonarQube issue count improvement. **Blocked:** no live SonarQube project or credentials; current `runs/ledger.jsonl` has no evidence entries.
- [ ] Produce an honest gate rejection -> retry -> pass trace; keep the evidence in the append-only ledger. **Blocked:** no real SonarQube/GitHub run has happened; do not substitute mock output for qualifying evidence.
- [ ] Show Omega role handoffs, persisted checkpoints, restart recovery, and readable logs in the six-hour run. **Blocked:** no six-hour Omega agent run exists. Current implementation uses Omega's durable run store but not the Omega agent runtime.
- [ ] Show safe allowlist, nightly cap, dry-run mode, no auto-merge, and honest morning report. **Blocked:** the controls are implemented/documented, but no authentic run/report demonstrates them yet.
- [ ] Capture a concise morning report with completed work, failures, unresolved items, both issue trends, and next human actions. **Blocked:** no authentic qualifying run has produced these results.

### 3. Bonus entries and final submission

- [ ] Star Omega on GitHub before submissions close; retain confirmation for the HomeView draw. **Blocked:** no GitHub CLI or authenticated GitHub session is available here.
- [ ] Publish an X post and a LinkedIn post before the deadline; mention Night Shift and tag Sonar, Future AGI, and WeMakeDevs on both. **Blocked:** no authenticated social account or posting integration is available.
- [ ] Add both social post links to the project submission for the social prize. **Blocked:** no posts or participant submission session exist yet.
- [ ] Do a final submission checklist: public repo, Sonar link, six-hour log, demo URL, feedback form, and all team registrations. **Blocked:** the prerequisite submission artifacts and account access are not present.

## Immediate next work

Completed in this pass: license, local secret-file audit, documentation accuracy review. `npm run typecheck` and `npm run verify-ledger` pass; `npm test` on this Windows machine reports 180 passing and 9 failing tests. Failures include subprocess/shell spawning, path/line-ending behavior and a timezone-sensitive date expectation. A clean POSIX test run is still needed. The crash script could not run because this environment has no usable Bash/`setsid` installation.

The remaining checklist items depend on external state that is absent here: a configured public GitHub repo and registrations, SonarQube credentials/project, a Tirion provider with available quota, social account sessions, and a POSIX environment for the crash script. The current code uses Omega's `FileDurableRunStore` but does not run the crew through Omega's agent runtime; resolve that before treating the Omega requirement as met. The attempted Tirion run can be retried after quota is restored or a different provider is approved.
