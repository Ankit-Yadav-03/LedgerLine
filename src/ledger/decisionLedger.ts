import { LEDGER_AGENTS, type LedgerBody, type LedgerEntry } from '../types.ts';
import { GENESIS_HASH, canonicalJson, sha256Hex } from '../util/hash.ts';
import { appendJsonl, dropTornTail, readJsonlLines, withFileLock, type LockOptions } from '../util/jsonl.ts';

/** What a caller supplies. seq and ts are assigned by the ledger. */
export type LedgerInput = Pick<LedgerBody, 'agent' | 'action' | 'subject' | 'detail'>;

export type VerifyResult =
  | { ok: true; entries: number; headHash: string }
  | { ok: false; entries: number; seq: number; reason: string };

const ENTRY_KEYS = ['seq', 'ts', 'agent', 'action', 'subject', 'detail', 'prevHash', 'hash'];

/** Chain rule (Technical_spec.md 3.2, architecture.md 8): sha256(prevHash + canonicalJson(body)). */
export function computeEntryHash(prevHash: string, body: LedgerBody): string {
  return sha256Hex(prevHash + canonicalJson(body));
}

function shapeError(v: unknown): string | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return 'not a JSON object';
  const e = v as Record<string, unknown>;
  const extra = Object.keys(e).find((k) => !ENTRY_KEYS.includes(k));
  if (extra !== undefined) return `unexpected field "${extra}" (unhashed fields are a tamper vector)`;
  if (!Number.isInteger(e.seq)) return 'seq is not an integer';
  if (typeof e.ts !== 'string' || Number.isNaN(Date.parse(e.ts))) return 'ts is not an ISO timestamp';
  if (typeof e.agent !== 'string' || !(LEDGER_AGENTS as readonly string[]).includes(e.agent)) return 'unknown agent';
  if (typeof e.action !== 'string' || e.action === '') return 'action missing';
  if (typeof e.subject !== 'string') return 'subject missing';
  if (typeof e.detail !== 'object' || e.detail === null || Array.isArray(e.detail)) return 'detail is not an object';
  if (typeof e.prevHash !== 'string' || typeof e.hash !== 'string') return 'hash fields missing';
  return null;
}

/** Walk the whole file and check every link. A torn tail (killed writer) fails verification. */
export async function verifyLedgerFile(path: string): Promise<VerifyResult> {
  const { lines, tornTail } = await readJsonlLines(path);
  let prevHash = GENESIS_HASH;
  for (let i = 0; i < lines.length; i++) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[i] ?? '');
    } catch {
      return { ok: false, entries: i, seq: i, reason: 'line is not valid JSON' };
    }
    const bad = shapeError(parsed);
    if (bad !== null) return { ok: false, entries: i, seq: i, reason: bad };
    const entry = parsed as LedgerEntry;
    if (entry.seq !== i) return { ok: false, entries: i, seq: i, reason: `expected seq ${i}, found ${entry.seq}` };
    if (entry.prevHash !== prevHash) return { ok: false, entries: i, seq: i, reason: 'prevHash does not match previous entry hash' };
    const { seq, ts, agent, action, subject, detail } = entry;
    if (computeEntryHash(prevHash, { seq, ts, agent, action, subject, detail }) !== entry.hash) {
      return { ok: false, entries: i, seq: i, reason: 'hash mismatch (entry was modified)' };
    }
    prevHash = entry.hash;
  }
  if (tornTail !== '') {
    return { ok: false, entries: lines.length, seq: lines.length, reason: 'torn_tail: incomplete trailing line (writer was killed mid-append)' };
  }
  return { ok: true, entries: lines.length, headHash: prevHash };
}

export type DecisionLedger = {
  append(input: LedgerInput): Promise<LedgerEntry>;
  /** Drop a torn trailing line left by a SIGKILLed writer. Call once at worker start and log the result. */
  recover(): Promise<{ droppedBytes: number }>;
  verify(): Promise<VerifyResult>;
  /** All entries, parsed. Does not verify the chain; call verify() for that. */
  entries(): Promise<LedgerEntry[]>;
};

export function createDecisionLedger(
  path: string,
  opts: { now?: () => Date; lock?: LockOptions } = {},
): DecisionLedger {
  const now = opts.now ?? (() => new Date());
  return {
    append: (input) =>
      withFileLock(
        path,
        async () => {
          if (!(LEDGER_AGENTS as readonly string[]).includes(input.agent)) {
            throw new Error(`ledger: unknown agent "${input.agent}"`);
          }
          const { lines, tornTail } = await readJsonlLines(path);
          if (tornTail !== '') throw new Error('ledger has a torn tail from an interrupted write; call recover() first');
          let seq = 0;
          let prevHash = GENESIS_HASH;
          const last = lines.at(-1);
          if (last !== undefined) {
            let prev: unknown;
            try {
              prev = JSON.parse(last);
            } catch {
              throw new Error('ledger tail is not valid JSON; run verify-ledger');
            }
            const bad = shapeError(prev);
            if (bad !== null) throw new Error(`ledger tail is malformed (${bad}); run verify-ledger`);
            seq = (prev as LedgerEntry).seq + 1;
            prevHash = (prev as LedgerEntry).hash;
          }
          const body: LedgerBody = {
            seq,
            ts: now().toISOString(),
            agent: input.agent,
            action: input.action,
            subject: input.subject,
            detail: input.detail,
          };
          const entry: LedgerEntry = { ...body, prevHash, hash: computeEntryHash(prevHash, body) };
          await appendJsonl(path, entry); // canonicalJson throws on non-finite numbers before any byte is written
          return entry;
        },
        opts.lock,
      ),
    recover: () => withFileLock(path, async () => ({ droppedBytes: await dropTornTail(path) }), opts.lock),
    verify: () => verifyLedgerFile(path),
    entries: async () => (await readJsonlLines(path)).lines.map((l) => JSON.parse(l) as LedgerEntry),
  };
}
