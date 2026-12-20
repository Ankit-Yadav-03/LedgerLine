// Mock GitHub REST + SonarQube Web API for scripts/crash-test.sh. It evaluates two SonarQube rules (S1764, S5863)
// by regex over the git ref being asked about, so the quality-issue loop is real: a fix must remove the pattern.
// Usage: node mock-services.ts --repo <clone> --port-file <file> --state-file <file> --project <key>
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';

const arg = (n: string) => process.argv[process.argv.indexOf(n) + 1] as string;
const repo = arg('--repo');
const project = arg('--project');
const stateFile = arg('--state-file');

type Pr = { number: number; head: string; open: boolean; labels: string[] };
const prs: Pr[] = [];
const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const persist = () => writeFileSync(stateFile, JSON.stringify({ prs }, null, 2));

const RULES: Array<{ rule: string; re: RegExp; message: string }> = [
  { rule: 'typescript:S1764', re: /\b(\w+) === \1\b/, message: 'Correct one of the identical sub-expressions on both sides of operator "==="' },
  { rule: 'typescript:S5863', re: /assert\.equal\((\w+), \1\)/, message: 'Replace this assertion that compares a value with itself' },
];

function issuesAt(ref: string) {
  const files = git('ls-tree', '-r', '--name-only', ref).split('\n').filter((f) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(f));
  const out: Array<{ key: string; rule: string; severity: string; component: string; message: string }> = [];
  for (const f of files) {
    git('show', `${ref}:${f}`).split('\n').forEach((line, i) => {
      for (const r of RULES) if (r.re.test(line)) out.push({ key: `${r.rule}:${f}:${i + 1}`, rule: r.rule, severity: 'MAJOR', component: `${project}:${f}`, message: r.message });
    });
  }
  return out;
}

const send = (res: import('node:http').ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};
const readBody = (req: import('node:http').IncomingMessage) => new Promise<string>((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const p = url.pathname;
  try {
    let m: RegExpMatchArray | null;
    if (req.method === 'GET' && /\/pulls$/.test(p)) {
      const head = (url.searchParams.get('head') ?? '').split(':').slice(1).join(':');
      return send(res, 200, prs.filter((x) => x.open && x.head === head).map((x) => ({ number: x.number, html_url: `http://mock/pr/${x.number}` })));
    }
    if (req.method === 'POST' && /\/pulls$/.test(p)) {
      const b = JSON.parse(await readBody(req)) as { head: string };
      const pr: Pr = { number: prs.length + 1, head: b.head, open: true, labels: [] };
      prs.push(pr);
      persist();
      return send(res, 201, { number: pr.number, html_url: `http://mock/pr/${pr.number}` });
    }
    if (req.method === 'PATCH' && (m = p.match(/\/pulls\/(\d+)$/))) {
      const pr = prs.find((x) => x.number === Number(m![1]));
      if (pr) pr.open = (JSON.parse(await readBody(req)) as { state: string }).state !== 'closed';
      persist();
      return send(res, 200, {});
    }
    if ((m = p.match(/\/issues\/(\d+)\/labels$/))) {
      const pr = prs.find((x) => x.number === Number(m![1]));
      if (req.method === 'POST') { pr?.labels.push(...(JSON.parse(await readBody(req)) as { labels: string[] }).labels); persist(); }
      return send(res, 200, (pr?.labels ?? []).map((name) => ({ name })));
    }
    if (p === '/api/qualitygates/project_status') {
      const n = Number(url.searchParams.get('pullRequest'));
      return prs.some((x) => x.number === n) ? send(res, 200, { projectStatus: { status: 'OK', conditions: [] } }) : send(res, 404, {});
    }
    if (p === '/api/issues/search') {
      const n = url.searchParams.get('pullRequest');
      const ref = n === null ? 'main' : prs.find((x) => x.number === Number(n))?.head;
      const issues = ref === undefined ? [] : issuesAt(ref);
      return send(res, 200, { issues, paging: { total: issues.length } });
    }
    send(res, 404, { error: `mock: no route ${req.method} ${p}` });
  } catch (e) {
    send(res, 500, { error: String(e) });
  }
});
server.listen(0, '127.0.0.1', () => {
  writeFileSync(arg('--port-file'), String((server.address() as { port: number }).port));
  persist();
});
