import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendJsonl, dropTornTail, readJsonlLines, withFileLock } from '../src/util/jsonl.ts';

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ledgerline-jsonl-'));
  file = join(dir, 'sub', 'x.jsonl');
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe('appendJsonl / readJsonlLines', () => {
  it('creates parent dirs and writes newline-terminated canonical lines', async () => {
    await appendJsonl(file, { b: 1, a: 2 });
    await appendJsonl(file, { c: 3 });
    expect(await readFile(file, 'utf8')).toBe('{"a":2,"b":1}\n{"c":3}\n');
    expect(await readJsonlLines(file)).toEqual({ lines: ['{"a":2,"b":1}', '{"c":3}'], tornTail: '' });
  });
  it('treats a missing file as empty', async () => {
    expect(await readJsonlLines(file)).toEqual({ lines: [], tornTail: '' });
  });
  it('reports a partial last line as a torn tail, not as a record', async () => {
    await appendJsonl(file, { ok: 1 });
    await writeFile(file, '{"ok":1}\n{"par', 'utf8');
    expect(await readJsonlLines(file)).toEqual({ lines: ['{"ok":1}'], tornTail: '{"par' });
  });
});

describe('dropTornTail', () => {
  it('truncates to the last newline and reports dropped bytes', async () => {
    await appendJsonl(file, { ok: 1 });
    await writeFile(file, '{"ok":1}\n{"par', 'utf8');
    expect(await dropTornTail(file)).toBe(5);
    expect(await readFile(file, 'utf8')).toBe('{"ok":1}\n');
  });
  it('empties a file that has no newline at all', async () => {
    await appendJsonl(file, { x: 1 });
    await writeFile(file, 'garbage', 'utf8');
    expect(await dropTornTail(file)).toBe(7);
    expect(await readFile(file, 'utf8')).toBe('');
  });
  it('is a no-op on a clean or missing file', async () => {
    expect(await dropTornTail(file)).toBe(0);
    await appendJsonl(file, { x: 1 });
    expect(await dropTornTail(file)).toBe(0);
  });
});

describe('withFileLock', () => {
  it('serialises concurrent callers in one process', async () => {
    let inside = 0;
    let maxInside = 0;
    await Promise.all(
      Array.from({ length: 10 }, () =>
        withFileLock(file, async () => {
          inside++;
          maxInside = Math.max(maxInside, inside);
          await new Promise((r) => setTimeout(r, 5));
          inside--;
        }),
      ),
    );
    expect(maxInside).toBe(1);
  });
  it('releases the lock when the callback throws', async () => {
    await expect(withFileLock(file, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await expect(withFileLock(file, async () => 'ok')).resolves.toBe('ok');
  });
  it('steals a lock whose owner PID is dead (SIGKILLed holder)', async () => {
    await appendJsonl(file, { x: 1 });
    await writeFile(`${file}.lock`, '2147483646', 'utf8'); // above Linux pid_max: cannot be alive
    await expect(withFileLock(file, async () => 'stolen', { timeoutMs: 1000 })).resolves.toBe('stolen');
  });
  it('waits on a live owner, then times out instead of stealing', async () => {
    await appendJsonl(file, { x: 1 });
    await writeFile(`${file}.lock`, String(process.pid), 'utf8');
    await expect(withFileLock(file, async () => 'never', { timeoutMs: 150 })).rejects.toThrow(/timed out/);
  });
});
