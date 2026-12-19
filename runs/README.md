# runs/ — how to read the artefacts

| File | What it is |
|---|---|
| `ledger.jsonl` | Hash-chained decision ledger. Every claim, fix, reject, retry and pass. Verify with `npm run verify-ledger`. |
| `spend.jsonl` | Tokens and wall-clock per attempt. No dollar figures. |
| `ratchet.jsonl` | Open flaky count and open SonarQube issue count, before/after each decision. |
| `checkpoints/<workItemId>/` | One JSON file per state transition. Latest wins on load. |
| `reports/morning-YYYY-MM-DD.md` | The morning report. |

All files are append-only JSONL except checkpoints and reports.
