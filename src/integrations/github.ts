import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// Local git helpers (the working clone of the sample repo) and the GitHub REST calls Ledgerline needs.
// There is deliberately no merge function anywhere in this file: PRs are opened and labelled, never merged.

const execFileP = promisify(execFile);
const GIT_IDENTITY = ['-c', 'user.name=Ledgerline', '-c', 'user.email=ledgerline@users.noreply.github.com'];

export function createGit(cwd: string) {
  async function g(args: string[], okCodes: number[] = []): Promise<{ stdout: string; code: number }> {
    try {
      const { stdout } = await execFileP('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 });
      return { stdout, code: 0 };
    } catch (e) {
      const err = e as { code?: number | string; stdout?: string; stderr?: string; message: string };
      if (typeof err.code === 'number' && okCodes.includes(err.code)) return { stdout: err.stdout ?? '', code: err.code };
      throw new Error(`git ${args.join(' ')} failed: ${(err.stderr ?? '').trim() || err.message}`);
    }
  }
  const trim = (s: string) => s.trim();

  return {
    headSha: async (ref = 'HEAD') => trim((await g(['rev-parse', ref])).stdout),
    currentBranch: async () => trim((await g(['rev-parse', '--abbrev-ref', 'HEAD'])).stdout),
    statusPorcelain: async () => (await g(['status', '--porcelain'])).stdout,
    branchExists: async (name: string) => (await g(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], [1])).code === 0,
    /** Back to a clean base branch. The target repo is a dedicated clone: this discards local changes. */
    checkoutBase: async (base: string) => {
      await g(['checkout', '-f', base]);
      await g(['clean', '-fd']);
    },
    checkoutDetached: async (base: string) => {
      await g(['checkout', '-f', '--detach', base]);
      await g(['clean', '-fd']);
    },
    /** Create the branch from base, or reset it to base if a crashed attempt left it behind. */
    startBranch: async (name: string, base: string) => {
      await g(['checkout', '-f', '-B', name, base]);
      await g(['clean', '-fd']);
    },
    checkout: async (name: string) => void (await g(['checkout', name])),
    deleteBranch: async (name: string) => void (await g(['branch', '-D', name], [1])),
    resetSoft: async (sha: string) => void (await g(['reset', '--soft', sha])),
    discardWorkingChanges: async () => {
      await g(['reset', '--hard', 'HEAD']);
      await g(['clean', '-fd']);
    },
    commitAll: async (message: string): Promise<string> => {
      await g(['add', '-A']);
      await g([...GIT_IDENTITY, 'commit', '-m', message]);
      return trim((await g(['rev-parse', 'HEAD'])).stdout);
    },
    lastSubject: async (ref = 'HEAD') => trim((await g(['log', '-1', '--format=%s', ref])).stdout),
    parentOf: async (sha: string) => trim((await g(['rev-parse', `${sha}^`])).stdout),
    changedFiles: async (from: string, to: string) =>
      (await g(['diff', '--name-only', from, to])).stdout.split('\n').filter((l) => l !== ''),
    /** File content at a revision, or null if it does not exist there. */
    showFile: async (rev: string, path: string): Promise<string | null> => {
      const r = await g(['show', `${rev}:${path}`], [128]);
      return r.code === 0 ? r.stdout : null;
    },
    /** Unified diff of the working tree against HEAD, including new files. Leaves nothing staged. */
    workingDiff: async (): Promise<string> => {
      await g(['add', '-A']);
      const diff = (await g(['diff', '--cached', 'HEAD'])).stdout;
      await g(['reset', '-q']);
      return diff;
    },
    workingChangedFiles: async (): Promise<string[]> => {
      await g(['add', '-A']);
      const files = (await g(['diff', '--cached', '--name-only', 'HEAD'])).stdout.split('\n').filter((l) => l !== '');
      await g(['reset', '-q']);
      return files;
    },
    push: async (branch: string) => void (await g(['push', '--set-upstream', 'origin', branch])),
    deleteRemoteBranch: async (branch: string) => void (await g(['push', 'origin', '--delete', branch], [1])),
  };
}
export type Git = ReturnType<typeof createGit>;

export type GithubOptions = { apiUrl: string; token: string; repo: string; fetchImpl?: typeof fetch };
export type PullRequest = { number: number; url: string };

export function createGithubClient(opts: GithubOptions) {
  const doFetch = opts.fetchImpl ?? fetch;
  const owner = opts.repo.split('/')[0] ?? '';
  async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await doFetch(`${opts.apiUrl}/repos/${opts.repo}${path}`, {
      method,
      headers: { Authorization: `Bearer ${opts.token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new GithubError(res.status, `GitHub ${method} ${path} -> HTTP ${res.status}`, res.headers.get('retry-after'));
    return (await res.json()) as T;
  }
  type RawPr = { number: number; html_url: string };

  return {
    /** Open PR whose head is this branch, if any (so a duplicate PR is never opened). */
    findPrByHead: async (branch: string): Promise<PullRequest | undefined> => {
      const prs = await api<RawPr[]>('GET', `/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`);
      const pr = prs[0];
      return pr === undefined ? undefined : { number: pr.number, url: pr.html_url };
    },
    openPr: async (a: { head: string; base: string; title: string; body: string }): Promise<PullRequest> => {
      const pr = await api<RawPr>('POST', '/pulls', a);
      return { number: pr.number, url: pr.html_url };
    },
    getLabels: async (prNumber: number): Promise<string[]> => (await api<Array<{ name: string }>>('GET', `/issues/${prNumber}/labels`)).map((l) => l.name),
    addLabel: async (prNumber: number, label: string) => void (await api('POST', `/issues/${prNumber}/labels`, { labels: [label] })),
    closePr: async (prNumber: number) => void (await api('PATCH', `/pulls/${prNumber}`, { state: 'closed' })),
  };
}
export type GithubClient = ReturnType<typeof createGithubClient>;

export class GithubError extends Error {
  readonly status: number;
  readonly retryAfter: string | null;
  constructor(status: number, message: string, retryAfter: string | null) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}
