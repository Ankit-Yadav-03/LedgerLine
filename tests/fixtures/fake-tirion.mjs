#!/usr/bin/env node
// Deterministic stand-in for the Tirion CLI, for scripts/crash-test.sh. It is NOT Tirion: it only knows the repo
// that scripts/seed-flakes.sh creates. Contract it honours: `--prompt <file> --cwd <dir> --non-interactive`.
// Special behaviour to exercise the Gatekeeper: on the FIRST attempt for "retries on 429" it applies a bad fix.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const val = (flag) => args[args.indexOf(flag) + 1];
const prompt = readFileSync(val('--prompt'), 'utf8');
const cwd = val('--cwd');
const field = (name) => (prompt.match(new RegExp(`^- ${name}: (.*)$`, 'm')) ?? [])[1];
const file = field('File');
const test = field('Test');
const rule = field('SonarQube rule')?.split(' ')[0];
const retry = prompt.includes('## Previous attempt failed');

if (process.env.FAKE_TIRION_LOG) appendFileSync(process.env.FAKE_TIRION_LOG, `${JSON.stringify({ file, test, rule, retry })}\n`);

const path = join(cwd, file);
let src = readFileSync(path, 'utf8');
const SEED = 8;
const helper = `\nfunction mulberry32(a: number) { return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }\nconst rng = mulberry32(${SEED});\n`;
const afterImports = (s, add) => { const lines = s.split('\n'); let last = -1; lines.forEach((l, i) => { if (l.startsWith('import ')) last = i; }); lines.splice(last + 1, 0, add); return lines.join('\n'); };

let out = src;
if (rule === 'typescript:S1764') out = src.replace(/\b(\w+) === \1\b/, '$1 === 30');
else if (rule === 'typescript:S5863') out = src.replace(/assert\.equal\((\w+), \1\)/, "assert.equal($1, 'Total: 30')");
else if (/Math\.random/.test(src)) {
  out = test?.includes('retries on 429') && !retry
    ? src.replaceAll('Math.random() < 0.6 ? 429 : 200', '429') // bad fix: the test now always fails
    : afterImports(src, helper).replaceAll('Math.random()', 'rng()');
} else if (/Date\.now\(\) % 30/.test(src)) out = src.replace('Date.now() % 30', '30');
else if (/describe\.shuffle/.test(src)) out = src.replace("import { describe, it, expect }", 'import { beforeEach, describe, it, expect }').replace("describe.shuffle('queue', () => {", "describe.shuffle('queue', () => {\n  beforeEach(() => { shared.counter = 0; });");

if (out === src) { console.log('UNSTABLE'); process.exit(0); }
writeFileSync(path, out);
console.log(`fake-tirion: edited ${file}`);
