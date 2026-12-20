#!/usr/bin/env bash
# Create the Ledgerline sample repo: 4 deliberately flaky tests (randomness x2, timing, test order) and
# 2 tests carrying SonarQube-flaggable issues (S1764, S5863). Usage: scripts/seed-flakes.sh [target-dir]
# Push the result to a public GitHub repo, connect it to SonarQube Cloud, and point TARGET_REPO_PATH at it.
set -euo pipefail
TARGET="${1:-../sample-repo}"
if [ -e "$TARGET" ] && [ -n "$(ls -A "$TARGET" 2>/dev/null)" ]; then echo "refusing to seed non-empty directory: $TARGET" >&2; exit 1; fi
mkdir -p "$TARGET/src" "$TARGET/tests" "$TARGET/.github/workflows"
cd "$TARGET"

cat > package.json <<'EOF'
{
  "name": "ledgerline-sample",
  "private": true,
  "type": "module",
  "scripts": { "test": "vitest run" },
  "devDependencies": { "vitest": "^5.1.2" }
}
EOF
printf 'node_modules/\n' > .gitignore

cat > src/retryClient.ts <<'EOF'
export function runWithRetry(statuses: number[], maxAttempts: number): 'ok' | 'failed' {
  for (let i = 0; i < Math.min(maxAttempts, statuses.length); i++) {
    if (statuses[i] === 200) return 'ok';
    if (statuses[i] !== 429) return 'failed';
  }
  return 'failed';
}
EOF
cat > src/sum.ts <<'EOF'
export const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
EOF
cat > src/format.ts <<'EOF'
export const label = (n: number): string => `Total: ${n}`;
EOF

# --- flaky 1: randomness
cat > tests/retry.test.ts <<'EOF'
import { describe, it, expect } from 'vitest';
import { runWithRetry } from '../src/retryClient';

describe('retry client', () => {
  it('retries on 429', () => {
    // simulated server throttling: each of the first two responses is throttled 60% of the time
    const statuses = [Math.random() < 0.6 ? 429 : 200, Math.random() < 0.6 ? 429 : 200, 200];
    expect(runWithRetry(statuses, 2)).toBe('ok');
  });
  it('gives up on a 500', () => {
    expect(runWithRetry([500, 200], 3)).toBe('failed');
  });
});
EOF
# --- flaky 2: timing (depends on the wall clock)
cat > tests/debounce.test.ts <<'EOF'
import { describe, it, expect } from 'vitest';

describe('debounce', () => {
  it('fires before the deadline', async () => {
    let fired = false;
    setTimeout(() => { fired = true; }, 15);
    await new Promise((r) => setTimeout(r, Date.now() % 30)); // wait depends on the wall clock
    expect(fired).toBe(true);
  });
});
EOF
# --- flaky 3: test order (shuffled, shared module-level state)
cat > tests/queue.test.ts <<'EOF'
import { describe, it, expect } from 'vitest';

const shared = { counter: 0 }; // module-level state shared by every test

describe.shuffle('queue', () => {
  it('mutates the shared counter', () => {
    shared.counter += 1;
    expect(shared.counter).toBeGreaterThan(0);
  });
  it('starts from zero', () => {
    expect(shared.counter).toBe(0); // fails whenever the test above ran first
  });
});
EOF
# --- flaky 4: randomness
cat > tests/weighted.test.ts <<'EOF'
import { describe, it, expect } from 'vitest';

describe('weighted pick', () => {
  it('favours the heavy item', () => {
    const pick = Math.random() < 0.6 ? 'heavy' : 'light';
    expect(pick).toBe('heavy');
  });
});
EOF
# --- SonarQube issue 1 (typescript:S1764, identical operands)
cat > tests/math.test.ts <<'EOF'
import { describe, it, expect } from 'vitest';
import { sum } from '../src/sum';

describe('sum', () => {
  it('adds items', () => {
    const total = sum([10, 20]);
    expect(total === total).toBe(true); // meant to compare against the expected total
  });
});
EOF
# --- SonarQube issue 2 (typescript:S5863, assertion of a value against itself)
cat > tests/format.test.ts <<'EOF'
import { describe, it } from 'vitest';
import assert from 'node:assert';
import { label } from '../src/format';

describe('format', () => {
  it('labels totals', () => {
    const text = label(30);
    assert.equal(text, text); // meant to compare against the expected label
  });
});
EOF

cat > sonar-project.properties <<'EOF'
sonar.projectKey=REPLACE_WITH_YOUR_PROJECT_KEY
sonar.organization=REPLACE_WITH_YOUR_ORG
sonar.sources=src
sonar.tests=tests
sonar.test.inclusions=tests/**
EOF
cat > .github/workflows/sonar.yml <<'EOF'
name: SonarQube
on:
  push: { branches: [main] }
  pull_request: { types: [opened, synchronize, reopened] }
jobs:
  sonar:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: SonarSource/sonarqube-scan-action@v5
        env: { SONAR_TOKEN: "${{ secrets.SONAR_TOKEN }}" }
EOF

npm install --silent --no-audit --no-fund
git init -q -b main
git add -A
git -c user.name="Ledgerline Seed" -c user.email=seed@users.noreply.github.com commit -q -m "Seed: 4 flaky tests + 2 SonarQube-flaggable test issues"
echo "seeded $TARGET (4 flaky tests, 2 test-code issues)"
