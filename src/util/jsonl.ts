import { mkdir, open, readFile, rename, stat, truncate, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { canonicalJson } from './hash.ts';

function isErrno(e: unknown, code: string): boolean {
  return typeof e === 'object' && e !== null && (e as NodeJS.ErrnoException).code === code;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Complete lines plus any trailing partial line. A partial line means a writer was killed mid-write
 * (the record was never committed). It is reported, never silently parsed or hidden.
 */
export async function readJsonlLines(path: string): Promise<{ lines: string[]; tornTail: string }> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (e) {
    if (isErrno(e, 'ENOENT')) return { lines: [], tornTail: '' };
    throw e;
  }
  const parts = text.split('\n');
  const tornTail = parts.pop() ?? '';
  return { lines: parts, tornTail };
}

/** Append one record as a single newline-terminated line, fsynced before returning. */
export async function appendJsonl(path: string, record: unknown): Promise<void> {
  const line = `${canonicalJson(record)}\n`;
  await mkdir(dirname(path), { recursive: true });
  const fh = await open(path, 'a');
  try {
    await fh.write(line);
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** Truncate a trailing partial line. Returns the number of bytes dropped (0 if the file was clean). */
export async function dropTornTail(path: string): Promise<number> {
  let buf: Buffer;
  try {
    buf = await readFile(path);
  } catch (e) {
    if (isErrno(e, 'ENOENT')) return 0;
    throw e;
  }
  const keep = buf.lastIndexOf(0x0a) + 1;
  const dropped = buf.length - keep;
  if (dropped > 0) await truncate(path, keep);
  return dropped;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !isErrno(e, 'ESRCH');
  }
}

/** True if the lock was stale (or vanished) and the caller should retry acquiring immediately. */
async function tryStealStaleLock(lockPath: string, staleMs: number): Promise<boolean> {
  let pid: number;
  let mtimeMs: number;
  try {
    const [text, st] = await Promise.all([readFile(lockPath, 'utf8'), stat(lockPath)]);
    pid = Number.parseInt(text, 10);
    mtimeMs = st.mtimeMs;
  } catch (e) {
    if (isErrno(e, 'ENOENT')) return true;
    throw e;
  }
  const holderDead = Number.isInteger(pid) && pid > 0 ? !isAlive(pid) : Date.now() - mtimeMs > staleMs;
  if (!holderDead) return false;
  // Known residual race: two contenders can both judge the same dead lock stale, and the slower
  // one can then rename a lock the faster one just created. The window is microseconds and needs
  // a holder that was SIGKILLed; accepted rather than adding a dependency.
  const graveyard = `${lockPath}.stale.${process.pid}`;
  await rename(lockPath, graveyard).catch((e: unknown) => {
    if (!isErrno(e, 'ENOENT')) throw e;
  });
  await unlink(graveyard).catch(() => {});
  return true;
}

export type LockOptions = { timeoutMs?: number; staleMs?: number };

/**
 * Cross-process mutex via an exclusive-create lock file holding the owner's PID.
 * A lock whose owner PID is dead (SIGKILL) is stolen. A lock with an unreadable PID is stolen
 * after staleMs. A live owner is waited on until timeoutMs, then this throws.
 */
export async function withFileLock<T>(path: string, fn: () => Promise<T>, opts: LockOptions = {}): Promise<T> {
  const lockPath = `${path}.lock`;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const staleMs = opts.staleMs ?? 30_000;
  await mkdir(dirname(path), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fh = await open(lockPath, 'wx');
      try {
        await fh.write(String(process.pid));
      } catch (e) {
        await fh.close();
        await unlink(lockPath).catch(() => {});
        throw e;
      }
      await fh.close();
      break;
    } catch (e) {
      if (!isErrno(e, 'EEXIST')) throw e;
      if (await tryStealStaleLock(lockPath, staleMs)) continue;
      if (Date.now() >= deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for lock ${lockPath}`);
      await sleep(5 + Math.random() * 20);
    }
  }
  try {
    return await fn();
  } finally {
    await unlink(lockPath).catch(() => {});
  }
}
