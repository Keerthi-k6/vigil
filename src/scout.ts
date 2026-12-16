import { matchesAnyGlob } from './config.ts';
import type { Target } from './config.ts';
import type { NewEntry } from './ledger.ts';
import { DEFAULT_RULE_ALLOWLIST } from './rules.ts';
import type { SonarIssue } from './sonar.ts';
import { compareStrings } from './util.ts';

const CORRECTNESS_TYPES = new Set(['BUG', 'VULNERABILITY']);
const OPEN_STATUSES = new Set(['OPEN', 'CONFIRMED', 'REOPENED']);
const SEVERITY_ORDER = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'INFO'];

export function allowlistFor(target: Target): readonly string[] {
  return target.ruleAllowlist ?? DEFAULT_RULE_ALLOWLIST;
}

function severityRank(severity: string): number {
  const i = SEVERITY_ORDER.indexOf(severity);
  return i === -1 ? SEVERITY_ORDER.length : i;
}

/** Severity first (BLOCKER highest), then issue key, so the same Sonar data always yields the same pick. */
export function compareIssues(a: SonarIssue, b: SonarIssue): number {
  return severityRank(a.severity) - severityRank(b.severity) || compareStrings(a.key, b.key);
}

export interface EligibilityOptions {
  target: Target;
  /** Issue keys the ledger already considers attempted. */
  isAttempted: (issueKey: string) => boolean;
}

export function isEligible(issue: SonarIssue, o: EligibilityOptions): boolean {
  return (
    isSafeKey(issue.key) &&
    CORRECTNESS_TYPES.has(issue.type) &&
    OPEN_STATUSES.has(issue.status) &&
    allowlistFor(o.target).includes(issue.rule) &&
    matchesAnyGlob(issue.file, o.target.sourceGlobs) &&
    !o.isAttempted(issue.key)
  );
}

/** Eligible issues in pick order. */
export function rankCandidates(issues: readonly SonarIssue[], o: EligibilityOptions): SonarIssue[] {
  return issues.filter((i) => isEligible(i, o)).sort(compareIssues);
}

export interface PickOptions extends EligibilityOptions {
  /** True when a branch or PR for the issue already exists (git or the fork); such issues are passed over. */
  isTaken?: (issue: SonarIssue) => Promise<boolean>;
}

/** The single best candidate, or null when nothing qualifies. */
export async function pickFinding(issues: readonly SonarIssue[], o: PickOptions): Promise<SonarIssue | null> {
  for (const issue of rankCandidates(issues, o)) {
    if (o.isTaken && (await o.isTaken(issue))) continue;
    return issue;
  }
  return null;
}

export function branchFor(target: string, issueKey: string): string {
  return `vigil/${target}/${issueKey}`;
}

/** Worktree path relative to the repository root (`.work/<target>/<issueKey>`). */
export function worktreeFor(target: string, issueKey: string): string {
  return `.work/${target}/${issueKey}`;
}

/** Issue keys come from Sonar but end up in paths and ref names, so reject anything unusual. */
export function isSafeKey(issueKey: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(issueKey);
}

export function entryFromIssue(issue: SonarIssue, target: Target): NewEntry {
  if (!isSafeKey(issue.key)) throw new Error('refusing issue key with unexpected characters');
  return {
    issueKey: issue.key,
    target: target.name,
    rule: issue.rule,
    file: issue.file,
    line: issue.line,
    message: issue.message,
    severity: issue.severity,
    branch: branchFor(target.name, issue.key),
    worktree: worktreeFor(target.name, issue.key),
  };
}
