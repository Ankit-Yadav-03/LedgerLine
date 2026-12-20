# Demo storyboard (<= 3:00, with buffer — do not storyboard to exactly 3:00)

This is a recording plan, not evidence that these beats have already happened. Replace the illustrative F1/Q1 labels and screen captures with IDs and artifacts from a genuine run. Do not record or present any beat until the matching real Tirion, SonarQube, Omega, and recovery evidence exists.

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
