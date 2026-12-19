import { describe, expect, it } from 'vitest';
import { componentToPath, createSonarClient, isTestFilePath } from '../src/integrations/sonarqube.ts';

function fakeClock() {
  let t = 0;
  const sleeps: number[] = [];
  return { sleeps, now: () => t, sleep: async (ms: number) => { sleeps.push(ms); t += ms; } };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('isTestFilePath / componentToPath', () => {
  it.each([
    ['tests/a.ts', true],
    ['src/__tests__/a.ts', true],
    ['src/retry.test.ts', true],
    ['src/retry.spec.tsx', true],
    ['src/retry.ts', false],
    ['src/latest/retry.ts', false],
  ])('%s -> %s', (p, expected) => expect(isTestFilePath(p)).toBe(expected));
  it('strips the project key prefix', () => {
    expect(componentToPath('proj', 'proj:tests/a.test.ts')).toBe('tests/a.test.ts');
    expect(componentToPath('proj', 'other:tests/a.test.ts')).toBe('other:tests/a.test.ts');
  });
});

describe('getQualityGate', () => {
  it('returns OK with mapped conditions and sends the bearer token and PR number', async () => {
    const c = fakeClock();
    let url = '';
    let auth = '';
    const client = createSonarClient({
      hostUrl: 'https://sonar.test', token: 'tok', pollTimeoutMs: 60_000, ...c,
      fetchImpl: async (u, init) => {
        url = String(u);
        auth = new Headers(init?.headers).get('authorization') ?? '';
        return json({ projectStatus: { status: 'OK', conditions: [{ metricKey: 'new_violations', actualValue: '0', status: 'OK' }] } });
      },
    });
    const r = await client.getQualityGate('proj', 7);
    expect(r).toEqual({ status: 'OK', conditions: [{ metric: 'new_violations', actual: '0', status: 'OK' }] });
    expect(url).toBe('https://sonar.test/api/qualitygates/project_status?projectKey=proj&pullRequest=7');
    expect(auth).toBe('Bearer tok');
  });
  it('treats WARN as ERROR: only OK passes', async () => {
    const c = fakeClock();
    const client = createSonarClient({ hostUrl: 'h', token: 't', pollTimeoutMs: 1000, ...c, fetchImpl: async () => json({ projectStatus: { status: 'WARN', conditions: [] } }) });
    expect((await client.getQualityGate('p', 1)).status).toBe('ERROR');
  });
  it('polls with exponential backoff 2s -> 30s while the analysis is missing, then succeeds', async () => {
    const c = fakeClock();
    let n = 0;
    const client = createSonarClient({
      hostUrl: 'h', token: 't', pollTimeoutMs: 300_000, ...c,
      fetchImpl: async () => (++n <= 7 ? new Response('', { status: 404 }) : json({ projectStatus: { status: 'ERROR', conditions: [{ metricKey: 'coverage', actualValue: '10', status: 'ERROR' }] } })),
    });
    const r = await client.getQualityGate('p', 1);
    expect(c.sleeps).toEqual([2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    expect(r.status).toBe('ERROR');
    expect(r.reason).toBeUndefined();
    expect(r.conditions[0]?.metric).toBe('coverage');
  });
  it('reports analysis_timeout when the analysis never appears (NONE and 404 alike)', async () => {
    for (const respond of [() => new Response('', { status: 404 }), () => json({ projectStatus: { status: 'NONE' } })]) {
      const c = fakeClock();
      const client = createSonarClient({ hostUrl: 'h', token: 't', pollTimeoutMs: 20_000, ...c, fetchImpl: async () => respond() });
      expect(await client.getQualityGate('p', 1)).toEqual({ status: 'ERROR', conditions: [], reason: 'analysis_timeout' });
    }
  });
  it('retries transient 5xx but fails fast on 401', async () => {
    const c = fakeClock();
    let n = 0;
    const ok = createSonarClient({ hostUrl: 'h', token: 't', pollTimeoutMs: 1000, ...c, fetchImpl: async () => (++n < 3 ? new Response('', { status: 503 }) : json({ projectStatus: { status: 'OK' } })) });
    expect((await ok.getQualityGate('p', 1)).status).toBe('OK');
    const bad = createSonarClient({ hostUrl: 'h', token: 't', pollTimeoutMs: 1000, ...fakeClock(), fetchImpl: async () => new Response('', { status: 401 }) });
    await expect(bad.getQualityGate('p', 1)).rejects.toThrow('HTTP 401');
  });
});

describe('listTestFileIssues', () => {
  it('keeps only test-file issues and pages through results', async () => {
    const urls: string[] = [];
    const mk = (n: number, file: string) => ({ key: `K${n}`, rule: 'typescript:S1764', severity: 'MAJOR', component: `proj:${file}`, message: 'm' });
    const client = createSonarClient({
      hostUrl: 'https://h.test', token: 't', pollTimeoutMs: 1, ...fakeClock(),
      fetchImpl: async (u) => {
        urls.push(String(u));
        const page = new URL(String(u)).searchParams.get('p');
        return page === '1'
          ? json({ issues: [mk(1, 'tests/a.test.ts'), mk(2, 'src/prod.ts')], paging: { total: 501 } })
          : json({ issues: [mk(3, 'src/b.spec.ts')], paging: { total: 501 } });
      },
    });
    const issues = await client.listTestFileIssues('proj');
    expect(issues.map((i) => i.key)).toEqual(['K1', 'K3']);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain('resolved=false');
  });
  it('scopes to a pull request when asked', async () => {
    let url = '';
    const client = createSonarClient({ hostUrl: 'h', token: 't', pollTimeoutMs: 1, ...fakeClock(), fetchImpl: async (u) => { url = String(u); return json({ issues: [], paging: { total: 0 } }); } });
    await client.listTestFileIssues('proj', { pullRequest: 9 });
    expect(url).toContain('pullRequest=9');
  });
});
