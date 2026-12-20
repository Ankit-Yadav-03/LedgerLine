import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildTestCommand, normaliseFailure, parseVitestJson, runTests } from '../src/integrations/testRunner.ts';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'ledgerline-tr-')); });
afterEach(() => rm(dir, { recursive: true, force: true }));

const sample = (cwd: string) => ({
  testResults: [
    { name: join(cwd, 'tests', 'a.test.ts'), assertionResults: [
      { fullName: 'retry client retries on 429', status: 'failed', failureMessages: ['AssertionError: expected 3 to be 2\n    at stack...'] },
      { ancestorTitles: ['retry client'], title: 'gives up', status: 'passed', failureMessages: [] },
      { fullName: 'todo test', status: 'todo', failureMessages: [] },
    ] },
    { name: join(cwd, 'tests', 'broken.test.ts'), assertionResults: [] },
  ],
});

describe('parseVitestJson', () => {
  it('maps statuses, relative posix paths, full names and first-line failure messages', () => {
    expect(parseVitestJson(JSON.stringify(sample('/repo')), '/repo')).toEqual([
      { file: 'tests/a.test.ts', fullName: 'retry client retries on 429', status: 'failed', failureMessages: ['AssertionError: expected 3 to be 2'] },
      { file: 'tests/a.test.ts', fullName: 'retry client gives up', status: 'passed', failureMessages: [] },
      { file: 'tests/a.test.ts', fullName: 'todo test', status: 'skipped', failureMessages: [] },
    ]);
  });
  it('strips ANSI and truncates', () => {
    expect(normaliseFailure('\u001b[31mboom\u001b[39m\nstack')).toBe('boom');
    expect(normaliseFailure('x'.repeat(500))).toHaveLength(300);
  });
});

describe('buildTestCommand', () => {
  it('appends output file, file and an escaped -t filter, shell-quoted', () => {
    expect(buildTestCommand('npx vitest run --reporter=json', '/tmp/o.json', "tests/it's.test.ts", 'a (b) [c]')).toBe(
      `npx vitest run --reporter=json --outputFile='/tmp/o.json' 'tests/it'\\''s.test.ts' -t 'a.*\\(b\\).*\\[c\\]'`,
    );
  });
});

describe('name filter (regression: Vitest 5 matches -t against "suite > test", a space-joined name matched nothing)', () => {
  it.each([['retry client > retries on 429'], ['retry client retries on 429']])('the pattern for "retry client retries on 429" matches %s', (name) => {
    const m = /-t '([^']*)'/.exec(buildTestCommand('v', '/o', undefined, 'retry client retries on 429'));
    expect(new RegExp(m![1] as string).test(name)).toBe(true);
  });
  it('does not match an unrelated test', () => {
    const m = /-t '([^']*)'/.exec(buildTestCommand('v', '/o', undefined, 'retry client retries on 429'));
    expect(new RegExp(m![1] as string).test('retry client > gives up on a 500')).toBe(false);
  });
});

describe('runTests', () => {
  it('runs the command, passes TZ=UTC, and parses the --outputFile JSON', async () => {
    const bin = join(dir, 'fakevitest.js');
    await writeFile(bin, `#!/usr/bin/env node
const fs=require('node:fs');
const out=process.argv.find(a=>a.startsWith('--outputFile=')).slice(13);
fs.writeFileSync(out, JSON.stringify({testResults:[{name:process.cwd()+'/t.test.ts',assertionResults:[{fullName:'tz '+process.env.TZ,status:'passed',failureMessages:[]}]}]}));
process.exit(0);`);
    await chmod(bin, 0o755);
    const r = await runTests({ cwd: dir, command: bin, file: 't.test.ts' });
    expect(r.error).toBeUndefined();
    expect(r.outcomes).toEqual([{ file: 't.test.ts', fullName: 'tz UTC', status: 'passed', failureMessages: [] }]);
  });
  it('reports a failing run (exit 1 with results) as outcomes, not as an error', async () => {
    const bin = join(dir, 'f.js');
    await writeFile(bin, `#!/usr/bin/env node
const fs=require('node:fs');const out=process.argv.find(a=>a.startsWith('--outputFile=')).slice(13);
fs.writeFileSync(out, JSON.stringify({testResults:[{name:process.cwd()+'/t.test.ts',assertionResults:[{fullName:'x',status:'failed',failureMessages:['no']}]}]}));process.exit(1);`);
    await chmod(bin, 0o755);
    const r = await runTests({ cwd: dir, command: bin });
    expect(r).toMatchObject({ exitCode: 1, outcomes: [{ status: 'failed' }] });
  });
  it('returns an error (not a throw) when no JSON is produced, and kills a hung run on timeout', async () => {
    const none = join(dir, 'n.js');
    await writeFile(none, '#!/usr/bin/env node\nprocess.exit(2);');
    await chmod(none, 0o755);
    expect(await runTests({ cwd: dir, command: none })).toMatchObject({ outcomes: [], exitCode: 2, error: 'no JSON result produced' });
    const hang = join(dir, 'h.js');
    await writeFile(hang, '#!/usr/bin/env node\nsetInterval(()=>{},1000);');
    await chmod(hang, 0o755);
    expect(await runTests({ cwd: dir, command: hang, timeoutMs: 300 })).toMatchObject({ outcomes: [], timedOut: true });
  }, 15_000);
});
