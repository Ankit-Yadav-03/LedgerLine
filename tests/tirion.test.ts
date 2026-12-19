import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { callTirion } from '../src/integrations/tirion.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ledgerline-tirion-test-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function fakeBin(body: string): Promise<string> {
  const p = join(dir, 'fake-tirion');
  await writeFile(p, `#!/usr/bin/env node\n${body}\n`, 'utf8');
  await chmod(p, 0o755);
  return p;
}

describe('callTirion', () => {
  it('passes --prompt <file> --cwd <cwd> --non-interactive, with the prompt text in the file', async () => {
    const out = join(dir, 'seen.json');
    const bin = await fakeBin(`
      const fs = require('node:fs');
      const a = process.argv.slice(2);
      fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ args: a.filter((x,i)=> i!==1), prompt: fs.readFileSync(a[1],'utf8'), cwd: process.cwd() }));
      console.log('done');`);
    const r = await callTirion({ prompt: 'HELLO PROMPT', cwd: dir, bin });
    expect(r).toMatchObject({ exitCode: 0, timedOut: false });
    expect(r.stdout.trim()).toBe('done');
    const seen = JSON.parse(await readFile(out, 'utf8')) as { args: string[]; prompt: string; cwd: string };
    expect(seen.args).toEqual(['--prompt', '--cwd', dir, '--non-interactive']);
    expect(seen.prompt).toBe('HELLO PROMPT');
  });
  it('captures a non-zero exit code and stderr without throwing', async () => {
    const bin = await fakeBin(`console.error('bad'); process.exit(3);`);
    const r = await callTirion({ prompt: 'x', cwd: dir, bin });
    expect(r.exitCode).toBe(3);
    expect(r.stderr.trim()).toBe('bad');
  });
  it('kills a hung process on timeout and says so', async () => {
    const bin = await fakeBin(`setInterval(()=>{}, 1000);`);
    const r = await callTirion({ prompt: 'x', cwd: dir, bin, timeoutMs: 200 });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).not.toBe(0);
  }, 15_000);
  it('rejects when the binary does not exist', async () => {
    await expect(callTirion({ prompt: 'x', cwd: dir, bin: join(dir, 'nope') })).rejects.toThrow();
  });
});
