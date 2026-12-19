// SonarQube Cloud Web API: Technical_spec.md section 6.

export type QualityGateCondition = { metric: string; actual: string; status: string };
export type QualityGateResult = {
  status: 'OK' | 'ERROR' | 'NONE';
  conditions: QualityGateCondition[];
  /** Set to "analysis_timeout" when no analysis appeared before the poll timeout. */
  reason?: 'analysis_timeout';
};
export type SonarIssue = { key: string; rule: string; severity: string; component: string; message: string };

export type SonarClientOptions = {
  hostUrl: string;
  token: string;
  pollTimeoutMs: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

const BACKOFF_START_MS = 2_000;
const BACKOFF_MAX_MS = 30_000;
const PAGE_SIZE = 500;
const MAX_PAGES = 20;

export const TEST_FILE_PATTERN = /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

export function isTestFilePath(path: string): boolean {
  return TEST_FILE_PATTERN.test(path);
}

/** SonarQube component keys look like "<projectKey>:<path>". */
export function componentToPath(projectKey: string, component: string): string {
  const prefix = `${projectKey}:`;
  return component.startsWith(prefix) ? component.slice(prefix.length) : component;
}

type ProjectStatusBody = {
  projectStatus?: { status?: string; conditions?: Array<{ metricKey?: string; actualValue?: string; status?: string }> };
};
type IssuesBody = {
  issues?: Array<{ key: string; rule: string; severity: string; component: string; message: string }>;
  paging?: { total?: number };
};

export function createSonarClient(opts: SonarClientOptions) {
  const doFetch = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const headers = { Authorization: `Bearer ${opts.token}` };

  async function getJson<T>(path: string, params: Record<string, string>, allow404 = false): Promise<T | null> {
    const url = `${opts.hostUrl}${path}?${new URLSearchParams(params).toString()}`;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await doFetch(url, { headers });
        if (res.status === 404 && allow404) return null;
        if (res.status === 429 || res.status >= 500) throw new Error(`SonarQube ${path} -> HTTP ${res.status}`);
        if (!res.ok) throw new NonRetryableHttp(`SonarQube ${path} -> HTTP ${res.status}`);
        return (await res.json()) as T;
      } catch (e) {
        if (e instanceof NonRetryableHttp) throw e;
        lastErr = e;
        await sleep(500 * 2 ** attempt);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  /**
   * Poll the PR's quality gate with exponential backoff (2s -> 30s) until OK/ERROR.
   * 404 or NONE means the analysis has not landed yet; if that persists past the poll timeout the
   * result is ERROR with reason "analysis_timeout". WARN is treated as ERROR (only OK passes).
   */
  async function getQualityGate(projectKey: string, prNumber: number): Promise<QualityGateResult> {
    const deadline = now() + opts.pollTimeoutMs;
    let delay = BACKOFF_START_MS;
    for (;;) {
      const body = await getJson<ProjectStatusBody>(
        '/api/qualitygates/project_status',
        { projectKey, pullRequest: String(prNumber) },
        true,
      );
      const status = body?.projectStatus?.status;
      if (status === 'OK' || status === 'ERROR' || status === 'WARN') {
        const conditions = (body?.projectStatus?.conditions ?? []).map((c) => ({
          metric: c.metricKey ?? 'unknown',
          actual: c.actualValue ?? '',
          status: c.status ?? 'unknown',
        }));
        return { status: status === 'OK' ? 'OK' : 'ERROR', conditions };
      }
      if (now() + delay > deadline) return { status: 'ERROR', conditions: [], reason: 'analysis_timeout' };
      await sleep(delay);
      delay = Math.min(delay * 2, BACKOFF_MAX_MS);
    }
  }

  /** Open issues on test files. With pullRequest, the issues SonarQube found on that PR's analysis. */
  async function listTestFileIssues(projectKey: string, query: { pullRequest?: number } = {}): Promise<SonarIssue[]> {
    const out: SonarIssue[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const params: Record<string, string> = {
        componentKeys: projectKey,
        resolved: 'false',
        ps: String(PAGE_SIZE),
        p: String(page),
      };
      if (query.pullRequest !== undefined) params.pullRequest = String(query.pullRequest);
      const body = await getJson<IssuesBody>('/api/issues/search', params);
      const issues = body?.issues ?? [];
      for (const i of issues) {
        if (isTestFilePath(componentToPath(projectKey, i.component))) {
          out.push({ key: i.key, rule: i.rule, severity: i.severity, component: i.component, message: i.message });
        }
      }
      const total = body?.paging?.total ?? issues.length;
      if (page * PAGE_SIZE >= total || issues.length === 0) break;
    }
    return out;
  }

  return { getQualityGate, listTestFileIssues };
}

class NonRetryableHttp extends Error {}

export type SonarClient = ReturnType<typeof createSonarClient>;
