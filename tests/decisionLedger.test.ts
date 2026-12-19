import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { computeEntryHash, createDecisionLedger, verifyLedgerFile } from '../src/ledger/decisionLedger.ts';
import { GENESIS_HASH } from '../src/util/hash.ts';

let dir: string;
let file: string;
const fixedNow = () => new Date('2026-12-20T10:00:00.000Z');
const mk = () => createDecisionLedger(file, { now: fixedNow });
const input = (action: string, detail: Record<string, unknown> = {}) =>
  ({ agent: 'fixer', action, subject: 'item1', detail }) as const;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ledgerline-ledger-'));
  file = join(dir, 'ledger.jsonl');
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function rewriteLines(fn: (lines: string[]) => string[]): Promise<void> {
  const lines = (await readFile(file, 'utf8')).split('\n').filter((l) => l !== '');
  await writeFile(file, `${fn(lines).join('\n')}\n`, 'utf8');
}

describe('append', () => {
  it('first entry is seq 0, chains from the genesis hash, and uses the spec hash formula', async () => {
    const e = await mk().append(input('claim', { b: 1, a: 2 }));
    expect(e.seq).toBe(0);
    expect(e.prevHash).toBe(GENESIS_HASH);
    // formula pinned by hand, independent of util/hash.ts: sha256(prevHash + canonicalJson(body))
    const canonical = '{"action":"claim","agent":"fixer","detail":{"a":2,"b":1},"seq":0,"subject":"item1","ts":"2026-12-20T10:00:00.000Z"}';
    expect(e.hash).toBe(createHash('sha256').update(GENESIS_HASH + canonical).digest('hex'));
  });
  it('links each entry to the previous hash with monotonic seq', async () => {
    const l = mk();
    const a = await l.append(input('a'));
    const b = await l.append(input('b'));
    const c = await l.append(input('c'));
    expect([a.seq, b.seq, c.seq]).toEqual([0, 1, 2]);
    expect(b.prevHash).toBe(a.hash);
    expect(c.prevHash).toBe(b.hash);
    expect(computeEntryHash(b.prevHash, { seq: b.seq, ts: b.ts, agent: b.agent, action: b.action, subject: b.subject, detail: b.detail })).toBe(b.hash);
  });
  it('rejects NaN in detail and writes nothing', async () => {
    const l = mk();
    await l.append(input('a'));
    const before = await readFile(file, 'utf8');
    await expect(l.append(input('bad', { x: NaN }))).rejects.toThrow(TypeError);
    expect(await readFile(file, 'utf8')).toBe(before);
  });
  it('rejects an unknown agent at runtime', async () => {
    await expect(mk().append({ agent: 'tirion' as never, action: 'x', subject: 's', detail: {} })).rejects.toThrow(/unknown agent/);
  });
  it('keeps a valid chain under 25 parallel appends in one process', async () => {
    const l = mk();
    const entries = await Promise.all(Array.from({ length: 25 }, (_, i) => l.append(input('p', { i }))));
    expect(new Set(entries.map((e) => e.seq)).size).toBe(25);
    expect(await l.verify()).toMatchObject({ ok: true, entries: 25 });
  });
  it('keeps a valid chain when 4 separate processes append at once', async () => {
    const worker = fileURLToPath(new URL('./fixtures/append-worker.ts', import.meta.url));
    const run = (id: string) =>
      new Promise<void>((resolve, reject) => {
        const p = spawn(process.execPath, [worker, file, id, '15'], { stdio: ['ignore', 'ignore', 'pipe'] });
        let err = '';
        p.stderr.on('data', (d: Buffer) => (err += d.toString()));
        p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`worker ${id} exit ${code}: ${err}`))));
      });
    await Promise.all(['w1', 'w2', 'w3', 'w4'].map(run));
    expect(await verifyLedgerFile(file)).toMatchObject({ ok: true, entries: 60 });
  }, 30_000);
});

describe('verify', () => {
  it('passes an empty or missing ledger', async () => {
    expect(await verifyLedgerFile(file)).toEqual({ ok: true, entries: 0, headHash: GENESIS_HASH });
  });
  it('passes an intact chain and reports the head hash', async () => {
    const l = mk();
    await l.append(input('a'));
    const last = await l.append(input('b'));
    expect(await l.verify()).toEqual({ ok: true, entries: 2, headHash: last.hash });
  });
  it('detects an edited detail at the edited entry', async () => {
    const l = mk();
    for (const a of ['a', 'b', 'c']) await l.append(input(a, { v: 1 }));
    await rewriteLines((ls) => ls.map((x, i) => (i === 1 ? x.replace('"v":1', '"v":2') : x)));
    expect(await l.verify()).toMatchObject({ ok: false, seq: 1, reason: expect.stringContaining('hash mismatch') });
  });
  it('detects a deleted middle entry', async () => {
    const l = mk();
    for (const a of ['a', 'b', 'c']) await l.append(input(a));
    await rewriteLines((ls) => ls.filter((_, i) => i !== 1));
    expect(await l.verify()).toMatchObject({ ok: false, seq: 1 });
  });
  it('detects reordered entries', async () => {
    const l = mk();
    for (const a of ['a', 'b', 'c']) await l.append(input(a));
    await rewriteLines((ls) => [ls[0]!, ls[2]!, ls[1]!]);
    expect(await l.verify()).toMatchObject({ ok: false, seq: 1 });
  });
  it('detects a rewritten entry even when the attacker recomputes its own hash (breaks the next link)', async () => {
    const l = mk();
    for (const a of ['a', 'b', 'c']) await l.append(input(a, { v: 1 }));
    await rewriteLines((ls) =>
      ls.map((x, i) => {
        if (i !== 1) return x;
        const e = JSON.parse(x) as { seq: number; ts: string; agent: string; action: string; subject: string; detail: object; prevHash: string; hash: string };
        e.detail = { v: 999 };
        e.hash = createHash('sha256')
          .update(e.prevHash + JSON.stringify({ action: e.action, agent: e.agent, detail: e.detail, seq: e.seq, subject: e.subject, ts: e.ts }))
          .digest('hex');
        return JSON.stringify(e);
      }),
    );
    expect(await l.verify()).toMatchObject({ ok: false, seq: 2, reason: expect.stringContaining('prevHash') });
  });
  it('rejects unhashed extra fields', async () => {
    const l = mk();
    await l.append(input('a'));
    await rewriteLines((ls) => ls.map((x) => x.replace(/}$/, ',"note":"sneaky"}')));
    expect(await l.verify()).toMatchObject({ ok: false, seq: 0, reason: expect.stringContaining('unexpected field') });
  });
  it('rejects invalid JSON and unknown agents', async () => {
    const l = mk();
    await l.append(input('a'));
    await rewriteLines(() => ['not json']);
    expect(await l.verify()).toMatchObject({ ok: false, seq: 0, reason: 'line is not valid JSON' });
    await writeFile(file, '', 'utf8');
    await l.append(input('a'));
    await rewriteLines((ls) => ls.map((x) => x.replace('"agent":"fixer"', '"agent":"tirion"')));
    expect(await l.verify()).toMatchObject({ ok: false, seq: 0, reason: 'unknown agent' });
  });
  it('KNOWN LIMITATION: deleting trailing entries leaves a valid chain (anchor headHash externally, e.g. in the morning report)', async () => {
    const l = mk();
    for (const a of ['a', 'b', 'c']) await l.append(input(a));
    await rewriteLines((ls) => ls.slice(0, 2));
    expect(await l.verify()).toMatchObject({ ok: true, entries: 2 });
  });
});

describe('crash recovery (torn tail)', () => {
  it('verify fails on a torn tail, append refuses, recover() drops it, then the chain continues', async () => {
    const l = mk();
    const a = await l.append(input('a'));
    const torn = '{"seq":1,"ts":"20';
    await writeFile(file, `${await readFile(file, 'utf8')}${torn}`, 'utf8'); // simulated SIGKILL mid-write
    expect(await l.verify()).toMatchObject({ ok: false, reason: expect.stringContaining('torn_tail') });
    await expect(l.append(input('b'))).rejects.toThrow(/torn tail/);
    expect(await l.recover()).toEqual({ droppedBytes: torn.length });
    const b = await l.append(input('b'));
    expect(b.seq).toBe(1);
    expect(b.prevHash).toBe(a.hash);
    expect(await l.verify()).toMatchObject({ ok: true, entries: 2 });
  });
  it('recover() on a clean ledger drops nothing', async () => {
    const l = mk();
    await l.append(input('a'));
    expect(await l.recover()).toEqual({ droppedBytes: 0 });
  });
});
