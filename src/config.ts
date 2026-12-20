import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Allowlist, Limits } from './types.ts';

export type Config = {
  root: string;
  runsDir: string;
  promptsDir: string;
  limits: Limits;
  allowlist: Allowlist;
  dryRun: boolean;
  repoPath: string;
  githubRepo: string;
  githubToken: string;
  githubApiUrl: string;
  baseBranch: string;
  testCommand: string;
  tirionBin: string;
  tirionTimeoutMs: number;
  sonar: { hostUrl: string; token: string; projectKey: string };
  discordWebhookUrl: string | undefined;
  tickMinutes: number;
  windowHours: number;
};

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

function positiveInt(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer, got "${raw}"`);
  return n;
}

/** Env overrides config/*.json; config/*.json overrides nothing else (these are the defaults). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, root: string = process.cwd()): Config {
  const limits = readJson<Limits>(join(root, 'config', 'limits.json'));
  const allowlist = readJson<Allowlist>(join(root, 'config', 'allowlist.json'));
  limits.maxFixesPerNight = positiveInt('MAX_FIXES_PER_NIGHT', env.MAX_FIXES_PER_NIGHT, limits.maxFixesPerNight);
  limits.flakinessRuns = positiveInt('FLAKINESS_RUNS', env.FLAKINESS_RUNS, limits.flakinessRuns);
  limits.verificationRuns = positiveInt('VERIFICATION_RUNS', env.VERIFICATION_RUNS, limits.verificationRuns);
  return {
    root,
    runsDir: resolve(root, env.RUNS_DIR ?? 'runs'),
    promptsDir: join(root, 'prompts'),
    limits,
    allowlist,
    dryRun: env.DRY_RUN === 'true',
    repoPath: resolve(root, env.TARGET_REPO_PATH ?? '../sample-repo'),
    githubRepo: env.GITHUB_REPO ?? '',
    githubToken: env.GITHUB_TOKEN ?? '',
    githubApiUrl: (env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, ''),
    baseBranch: env.BASE_BRANCH ?? 'main',
    testCommand: env.TEST_COMMAND ?? 'npx vitest run --reporter=json',
    tirionBin: env.TIRION_BIN ?? 'tirion',
    tirionTimeoutMs: positiveInt('TIRION_TIMEOUT_MS', env.TIRION_TIMEOUT_MS, 600_000),
    sonar: {
      hostUrl: (env.SONAR_HOST_URL ?? 'https://sonarcloud.io').replace(/\/$/, ''),
      token: env.SONAR_TOKEN ?? '',
      projectKey: env.SONAR_PROJECT_KEY ?? '',
    },
    discordWebhookUrl: env.DISCORD_WEBHOOK_URL || undefined,
    tickMinutes: positiveInt('TICK_MINUTES', env.TICK_MINUTES, 20),
    windowHours: positiveInt('WINDOW_HOURS', env.WINDOW_HOURS, 6),
  };
}
