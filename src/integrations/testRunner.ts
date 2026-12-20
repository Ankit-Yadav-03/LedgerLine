import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';

export type TestOutcome = {
  file: string; // repo-relative, posix separators
  fullName: string;
  status: 'passed' | 'failed' | 'skipped';
  failureMessages: string[];
};

export type TestRunResult = { outcomes: TestOutcome[]; exitCode: number; timedOut: boolean; error?: string };

type VitestJson = {
  testResults?: Array<{
    name: string;
    assertionResults?: Array<{
      fullName?: string;
      title?: string;
      ancestorTitles?: string[];
      status: string;
      failureMessages?: string[];
    }>;
  }>;
};

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;

/** First line only, ANSI stripped, capped: stack traces differ per run and would defeat de-duplication. */
export function normaliseFailure(message: string): string {
  return (message.replace(ANSI, '').split('\n')[0] ?? '').trim().slice(0, 300);
}

export function parseVitestJson(raw: string | unknown, cwd: string): TestOutcome[] {
  const data = (typeof raw === 'string' ? JSON.parse(raw) : raw) as VitestJson;
  const out: TestOutcome[] = [];
  for (const suite of data.testResults ?? []) {
    const file = relative(cwd, suite.name).split(sep).join('/');
    for (const a of suite.assertionResults ?? []) {
      const fullName = a.fullName ?? [...(a.ancestorTitles ?? []), a.title ?? ''].join(' ').trim();
      out.push({
        file,
        fullName,
        status: a.status === 'passed' ? 'passed' : a.status === 'failed' ? 'failed' : 'skipped',
        failureMessages: (a.failureMessages ?? []).map(normaliseFailure).filter((m) => m !== ''),
      });
    }
  }
  return out;
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * Vitest matches -t against the suite hierarchy joined with " > " ("retry client > retries on 429"), while our
 * fullName joins with spaces. Spaces become ".*" so both forms match; callers still compare outcomes by exact fullName.
 */
const namePattern = (testName: string) => escapeRegex(testName).replace(/ /g, '.*');

export function buildTestCommand(base: string, outputFile: string, file?: string, testName?: string): string {
  return [
    base,
    `--outputFile=${q(outputFile)}`,
    file !== undefined ? q(file) : '',
    testName !== undefined ? `-t ${q(namePattern(testName))}` : '',
  ]
    .filter((p) => p !== '')
    .join(' ');
}

export type RunTestsOptions = {
  cwd: string;
  command: string; // e.g. "npx vitest run --reporter=json"
  file?: string;
  testName?: string;
  timeoutMs?: number;
};

/** Run the suite (or one file, or one test) once with a deterministic environment, parse Vitest's JSON. */
export async function runTests(opts: RunTestsOptions): Promise<TestRunResult> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const dir = await mkdtemp(join(tmpdir(), 'ledgerline-tests-'));
  const outputFile = join(dir, 'result.json');
  try {
    const { exitCode, timedOut, stdout } = await new Promise<{ exitCode: number; timedOut: boolean; stdout: string }>((resolve, reject) => {
      const child = spawn(buildTestCommand(opts.command, outputFile, opts.file, opts.testName), {
        cwd: opts.cwd,
        shell: true,
        detached: true, // own process group so a timeout kills npx -> vitest -> workers, not just the shell
        env: { ...process.env, TZ: 'UTC', CI: 'true' },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let stdout = '';
      let timedOut = false;
      child.stdout.on('data', (d: Buffer) => (stdout = (stdout + d.toString()).slice(-1_000_000)));
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      }, timeoutMs);
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code ?? 1, timedOut, stdout });
      });
    });
    let json: string | undefined;
    try {
      json = await readFile(outputFile, 'utf8');
    } catch {
      const start = stdout.indexOf('{"numTotalTestSuites"');
      if (start >= 0) json = stdout.slice(start);
    }
    if (json === undefined) return { outcomes: [], exitCode, timedOut, error: timedOut ? 'timed out' : 'no JSON result produced' };
    try {
      return { outcomes: parseVitestJson(json, opts.cwd), exitCode, timedOut };
    } catch (e) {
      return { outcomes: [], exitCode, timedOut, error: `unparseable JSON: ${(e as Error).message}` };
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
