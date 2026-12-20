import { dirname, posix } from 'node:path';

// Anti-suppression checks (PRD requirement 4). Pure functions: they take file contents, not git.

/** Naive comment stripper (// and /* *​/). Good enough to stop a commented-out assertion counting. */
export function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

const ASSERTION_RE = /\bexpect\s*\(|\bassert(?:\.\w+)?\s*\(|\.should\b/g;
const SUPPRESSOR_RE = /\b(?:it|test|describe)(?:\.\w+)*\.(?:skip|only|todo)\b|\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(/g;

export const countAssertions = (src: string): number => (stripComments(src).match(ASSERTION_RE) ?? []).length;
export const countSuppressors = (src: string): number => (stripComments(src).match(SUPPRESSOR_RE) ?? []).length;

const EXTS = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '.cjs'];

/** Repo-relative candidate paths for every relative import in `source`. */
export function directImportCandidates(file: string, source: string): Set<string> {
  const specs = new Set<string>();
  for (const m of source.matchAll(/(?:from|import)\s*\(?\s*['"](\.[^'"]*)['"]|require\(\s*['"](\.[^'"]*)['"]\s*\)/g)) {
    const s = m[1] ?? m[2];
    if (s !== undefined) specs.add(s);
  }
  const out = new Set<string>();
  for (const spec of specs) {
    const base = posix.normalize(posix.join(dirname(file).split('\\').join('/'), spec));
    out.add(base);
    const ext = posix.extname(base);
    const stem = ext === '' ? base : base.slice(0, -ext.length);
    for (const e of EXTS) {
      out.add(`${base}${e}`);
      out.add(`${stem}${e}`); // "./x.js" in TS ESM resolves to x.ts
      out.add(`${base}/index${e}`);
    }
  }
  return out;
}

const FORBIDDEN_RE =
  /(^|\/)(vitest|jest|vite|playwright)\.(config|workspace)\.|(^|\/)(setup|globalSetup|vitest\.setup|jest\.setup)[^/]*\.[cm]?[jt]s$|(^|\/)package(-lock)?\.json$|(^|\/)tsconfig[^/]*\.json$/;

export type Violation = {
  kind: 'assertions_reduced' | 'suppressor_added' | 'out_of_scope' | 'forbidden_file';
  file: string;
  detail: string;
};

export type ChangedFile = { path: string; before: string | null; after: string | null };

export function checkAntiSuppression(input: { targetFile: string; targetSource: string; files: ChangedFile[] }): Violation[] {
  const allowed = directImportCandidates(input.targetFile, input.targetSource);
  const out: Violation[] = [];
  for (const f of input.files) {
    if (FORBIDDEN_RE.test(f.path)) {
      out.push({ kind: 'forbidden_file', file: f.path, detail: 'test config, global setup, package and tsconfig files may not be changed' });
    } else if (f.path !== input.targetFile && !allowed.has(f.path)) {
      out.push({ kind: 'out_of_scope', file: f.path, detail: 'only the target file and its direct imports may change' });
    }
    const before = f.before === null ? 0 : countAssertions(f.before);
    const after = f.after === null ? 0 : countAssertions(f.after);
    if (after < before) out.push({ kind: 'assertions_reduced', file: f.path, detail: `assertion count ${before} -> ${after}` });
    const sBefore = f.before === null ? 0 : countSuppressors(f.before);
    const sAfter = f.after === null ? 0 : countSuppressors(f.after);
    if (sAfter > sBefore) out.push({ kind: 'suppressor_added', file: f.path, detail: `skip/only/x-test markers ${sBefore} -> ${sAfter}` });
  }
  return out;
}
