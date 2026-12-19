import { verifyLedgerFile } from '../src/ledger/decisionLedger.ts';

const path = process.argv[2] ?? 'runs/ledger.jsonl';
const result = await verifyLedgerFile(path);
if (result.ok) {
  console.log(`ledger OK: ${result.entries} entries, head ${result.headHash}`);
} else {
  console.error(`ledger BROKEN at seq ${result.seq}: ${result.reason}`);
  process.exit(1);
}
