import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAX_CAPTURE = 200_000; // keep the tail; Tirion output goes into a ledger detail
const KILL_GRACE_MS = 5_000;

export type TirionResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Extras beyond the Technical_spec.md section 5 contract. */
  timedOut: boolean;
  wallClockMs: number;
};

function tail(s: string): string {
  return s.length > MAX_CAPTURE ? s.slice(-MAX_CAPTURE) : s;
}

/**
 * Invoke `tirion --prompt <file> --cwd <cwd> --non-interactive` as a supervised subprocess.
 * Kills it on timeout (SIGTERM, then SIGKILL). Callers must pass a prompt that already contains the
 * item type's hard constraints: src/agents/fixer.ts is the only caller and enforces that.
 */
export async function callTirion(opts: {
  prompt: string;
  cwd: string;
  timeoutMs?: number;
  bin?: string;
}): Promise<TirionResult> {
  const timeoutMs = opts.timeoutMs ?? 600_000;
  const bin = opts.bin ?? 'tirion';
  const dir = await mkdtemp(join(tmpdir(), 'ledgerline-tirion-'));
  const promptFile = join(dir, 'prompt.md');
  await writeFile(promptFile, opts.prompt, 'utf8');
  const started = Date.now();
  try {
    return await new Promise<TirionResult>((resolve, reject) => {
      const child = spawn(bin, ['--prompt', promptFile, '--cwd', opts.cwd, '--non-interactive'], {
        cwd: opts.cwd,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      child.stdout.on('data', (d: Buffer) => (stdout = tail(stdout + d.toString())));
      child.stderr.on('data', (d: Buffer) => (stderr = tail(stderr + d.toString())));
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS).unref();
      }, timeoutMs);
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolve({
          exitCode: code ?? (signal !== null ? 128 : 1),
          stdout,
          stderr,
          timedOut,
          wallClockMs: Date.now() - started,
        });
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
