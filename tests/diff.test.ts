import { describe, expect, it } from 'vitest';
import { checkAntiSuppression, countAssertions, countSuppressors, directImportCandidates, stripComments } from '../src/util/diff.ts';

describe('assertion / suppressor counting', () => {
  it('counts expect, assert and should, and ignores commented-out ones', () => {
    const src = `expect(a).toBe(1);\nassert.equal(a, 1);\nassert(a);\nx.should.equal(1);\n// expect(b)\n/* expect(c) */`;
    expect(countAssertions(src)).toBe(4);
    expect(stripComments('const u = "http://x"; // gone')).toContain('http://x');
  });
  it.each(['it.skip("a")', 'describe.only("a")', 'test.concurrent.skip("a")', 'xit("a")', 'xdescribe("a")', 'fit("a")', 'it.todo("a")'])('flags %s', (s) => {
    expect(countSuppressors(s)).toBe(1);
  });
  it('does not flag normal tests or commented-out skips', () => {
    expect(countSuppressors('it("a"); describe("b"); // it.skip("c")')).toBe(0);
  });
});

describe('directImportCandidates', () => {
  it('resolves relative imports with extension variants and ignores packages', () => {
    const c = directImportCandidates('tests/a.test.ts', `import { x } from './helpers.js';\nimport y from '../src/util';\nimport z from 'vitest';\nconst w = require('./w');`);
    for (const p of ['tests/helpers.ts', 'tests/helpers.js', 'src/util.ts', 'src/util/index.ts', 'tests/w.ts']) expect(c.has(p)).toBe(true);
    expect([...c].some((p) => p.includes('vitest'))).toBe(false);
  });
});

describe('checkAntiSuppression', () => {
  const base = { targetFile: 'tests/a.test.ts', targetSource: `import { h } from './helpers';` };
  const ok = { path: 'tests/a.test.ts', before: 'expect(1).toBe(1)', after: 'expect(1).toBe(1); // seeded' };
  it('passes a clean stabilisation', () => expect(checkAntiSuppression({ ...base, files: [ok] })).toEqual([]));
  it('allows a direct import of the target to change', () => {
    expect(checkAntiSuppression({ ...base, files: [ok, { path: 'tests/helpers.ts', before: 'x', after: 'y' }] })).toEqual([]);
  });
  it('rejects reduced assertions, added suppressors, out-of-scope files and forbidden config', () => {
    const v = checkAntiSuppression({ ...base, files: [
      { path: 'tests/a.test.ts', before: 'expect(1).toBe(1); expect(2).toBe(2)', after: 'it.skip("x"); expect(1).toBe(1)' },
      { path: 'src/prod.ts', before: 'a', after: 'b' },
      { path: 'vitest.config.ts', before: 'a', after: 'b' },
      { path: 'package.json', before: '{}', after: '{"a":1}' },
    ] });
    expect(v.map((x) => x.kind).sort()).toEqual(['assertions_reduced', 'forbidden_file', 'forbidden_file', 'out_of_scope', 'suppressor_added']);
  });
  it('treats a deleted file with assertions as a reduction', () => {
    expect(checkAntiSuppression({ ...base, files: [{ path: 'tests/a.test.ts', before: 'expect(1).toBe(1)', after: null }] })[0]?.kind).toBe('assertions_reduced');
  });
});
