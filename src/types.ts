// Data models: Technical_spec.md section 3, plus Checkpoint from architecture.md section 7.
// Runtime-visible unions are `as const` arrays so the ledger can validate entries read from disk.

export const WORK_ITEM_TYPES = ['flaky_test', 'quality_issue'] as const;
export type WorkItemType = (typeof WORK_ITEM_TYPES)[number];

export const WORK_ITEM_STATUSES = [
  'detected',
  'claimed',
  'fixing',
  'verifying',
  'stabilised',
  'unresolved',
  'rejected',
  'queued_for_human',
] as const;
export type WorkItemStatus = (typeof WORK_ITEM_STATUSES)[number];

/** Fixer attempts per item before it is queued for a human (Technical_spec.md 4.3/4.4). */
export const MAX_ATTEMPTS = 2;

/** Skipped on resume (spec section 7). */
export const TERMINAL_STATUSES = ['stabilised', 'unresolved', 'rejected', 'queued_for_human'] as const;

// 3.1 Work item (unified: flaky test or SonarQube issue)
export type WorkItem = {
  id: string; // sha1(repo + file + testName | issueKey)
  type: WorkItemType;
  file: string;
  // flaky_test fields
  testName?: string;
  runs?: { total: number; passed: number; failed: number };
  flakinessScore?: number; // failed / total
  failureMessages?: string[]; // deduped
  // quality_issue fields
  sonarIssueKey?: string;
  sonarRuleKey?: string;
  sonarSeverity?: string;
  sonarMessage?: string; // not in spec 3.1: the Fixer prompt needs the issue text (spec 4.3 "issue detail")
  // shared
  status: WorkItemStatus;
  attempts: number;
  branch?: string;
  prUrl?: string;
  lastCheckpoint?: string;
  onAllowlist: boolean; // computed at detection time against config/allowlist.json
};

// 3.2 Decision ledger entry
export const LEDGER_AGENTS = ['runner', 'issueCollector', 'fixer', 'gatekeeper', 'reporter'] as const;
export type LedgerAgent = (typeof LEDGER_AGENTS)[number];

export type LedgerBody = {
  seq: number; // monotonic, starts at 0
  ts: string; // ISO8601
  agent: LedgerAgent;
  action: string; // e.g. "claim", "tirion_call", "gate_fail", "retry", "gate_pass", "nightly_cap_reached"
  subject: string; // work item id
  detail: Record<string, unknown>;
};

export type LedgerEntry = LedgerBody & {
  prevHash: string; // "0".repeat(64) for seq 0
  hash: string; // sha256(prevHash + canonicalJson(body)), see util/hash.ts
};

// 3.3 Spend ledger entry. Tokens and wall-clock only, no dollar figures.
export type SpendEntry = {
  ts: string;
  workItemId: string;
  attempt: number;
  agent: 'fixer' | 'gatekeeper';
  modelCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
  wallClockMs: number;
};

// 3.4 Ratchet entry (dual metric)
export type RatchetEntry = {
  ts: string;
  metric: 'flaky_count' | 'sonar_issue_count';
  before: number;
  after: number;
  verdict: 'held' | 'regressed';
  action: 'none' | 'revert';
  workItemId: string;
};

// architecture.md section 7
export type CheckpointStep =
  | 'detect' // not in architecture.md section 7's list, but detection is a state transition too
  | 'claim'
  | 'tirion_call'
  | 'commit'
  | 'verify_run'
  | 'gate_check'
  | 'ratchet'
  | 'terminal';

/** Per-attempt facts the spec's WorkItem has no field for. Merged forward from the previous checkpoint. */
export type CheckpointMeta = {
  windowKey?: string; // run id of the night this item was claimed in (nightly cap accounting)
  baseSha?: string;
  commitSha?: string;
  tirionOutcome?: 'changed' | 'unstable' | 'no_change' | 'error';
  verifyPasses?: number;
  verifyFailures?: number;
  failureReason?: string; // fed back into the Fixer prompt on attempt 2
  prNumber?: number;
  flakyBefore?: number;
  sonarBefore?: number;
  newCollateralFailures?: number;
  gateStatus?: 'OK';
  lastFailureMessage?: string;
  flakyAfter?: number;
  sonarAfter?: number;
};

export type Checkpoint = {
  workItemId: string;
  step: CheckpointStep;
  data: WorkItem;
  stepIndex?: number; // for verify_run
  meta?: CheckpointMeta;
  ts: string;
};

// 3.5 Config files
export type Allowlist = {
  flakyPatterns: string[];
  sonarRuleKeys: string[];
};

export type Limits = {
  maxFixesPerNight: number;
  flakinessRuns: number;
  verificationRuns: number;
  sonarPollTimeoutMs: number;
};
