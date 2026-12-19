// Spawned by tests/decisionLedger.test.ts to prove the lock works across real processes.
import { createDecisionLedger } from '../../src/ledger/decisionLedger.ts';

const [path, id, count] = process.argv.slice(2);
if (path === undefined || id === undefined || count === undefined) throw new Error('usage: append-worker <path> <id> <count>');
const ledger = createDecisionLedger(path);
for (let i = 0; i < Number(count); i++) {
  await ledger.append({ agent: 'fixer', action: 'tick', subject: id, detail: { i } });
}
