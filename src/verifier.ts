import { DEFAULT_CLASSIFICATION, matchesAnyGlob } from './config.ts';
import type { Classification, Target } from './config.ts';
import type { ProcResult } from './procs.ts';
import type { SonarIssue } from './sonar.ts';
import { compareStrings } from './util.ts';

export type RunKind = 'pass' | 'assertion-failure' | 'crash' | 'timeout' | 'collection-error';

export const CHECK_NAMES = ['testFailsOnBase', 'testPassesOnPatch', 'suiteNoNewFailures', 'diffScope', 'sonar'] as const;
export type CheckName = (typeof CHECK_NAMES)[number];

export interface Check {
  ok: boolean;
  [key: string]: unknown;
}

export interface NameStatusEntry {
  status: string;
  path: string;
  oldPath?: string;
}

export interface ScopeViolation {
  path: string;
  reason: string;
}

export interface SonarEvidence {
  analysisRevision: string | null;
  qualityGate: string | null;
  /** Gate conditions that failed but were waived (coverage only; see effectiveGateStatus). */
  waivedGateConditions?: string[];
  /** Open BUG/VULNERABILITY issues of the pull request analysis. */
  issues: SonarIssue[];
  newViolations: number | null;
}

export interface OriginalIssue {
  rule: string;
  file: string;
}

export interface Receipt {
  schema: 'vigil.receipt/1';
  issueKey: string;
  target: string;
  baseSha: string;
  patchSha: string;
  verdict: 'pass' | 'fail';
  checks: Record<CheckName, Check>;
  oneLineDiff: string;
  failingOutput: string;
  passingOutput: string;
  timings: { totalSec: number };
  costUsd: number;
  createdAt: string;
}

/** Paths a fix may never touch, whatever the globs say (CI, config, lockfiles, dependency manifests). */
export const FORBIDDEN_GLOBS: readonly string[] = [
  '.github/**',
  '**/package-lock.json',
  '**/yarn.lock',
  '**/pnpm-lock.yaml',
  '**/uv.lock',
  '**/poetry.lock',
  '**/Cargo.lock',
  '**/package.json',
  '**/pyproject.toml',
  '**/setup.py',
  '**/setup.cfg',
  '**/tox.ini',
  '**/Makefile',
  'sonar-project.properties',
];

const EXCERPT_MAX = 300;

function matchesAny(text: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => new RegExp(p, 'm').test(text));
}

/** Replace `{testFile}` in a command template. */
export function expandCommand(template: readonly string[], vars: Record<string, string>): string[] {
  return template.map((arg) => arg.replace(/\{(\w+)\}/g, (whole, name: string) => vars[name] ?? whole));
}

/** Classify one test run. The order matters: timeouts and crashes first, then collection errors. */
export function classifyRun(result: ProcResult, cls: Classification = DEFAULT_CLASSIFICATION): RunKind {
  if (result.timedOut) return 'timeout';
  if (result.signal !== null || result.exitCode === null) return 'crash';
  if (result.exitCode === 0) return 'pass';
  const output = `${result.stdout}\n${result.stderr}`;
  if (matchesAny(output, cls.collectionErrorPatterns)) return 'collection-error';
  if (cls.assertionExitCodes.includes(result.exitCode) && matchesAny(output, cls.assertionPatterns)) {
    return 'assertion-failure';
  }
  return 'crash';
}

/** The first meaningful failure line, capped, for the receipt. */
export function excerptOf(output: string, cls: Classification = DEFAULT_CLASSIFICATION): string {
  const lines = output.split('\n');
  const hit = lines.find((l) => matchesAny(l, cls.assertionPatterns)) ?? lines.find((l) => l.trim() !== '') ?? '';
  return hit.trim().slice(0, EXCERPT_MAX);
}

/** Sorted, unique failing test ids found in a suite's output. */
export function parseFailures(output: string, cls: Classification = DEFAULT_CLASSIFICATION): string[] {
  const re = new RegExp(cls.failureLinePattern, 'gm');
  const found = new Set<string>();
  for (const m of output.matchAll(re)) if (m[1]) found.add(m[1]);
  return [...found].sort(compareStrings);
}

export interface BaselineDiff {
  baseline: number;
  patched: number;
  newFailures: string[];
  fixed: string[];
}

export function diffBaseline(baseline: readonly string[], observed: readonly string[]): BaselineDiff {
  const base = new Set(baseline);
  const seen = new Set(observed);
  return {
    baseline: base.size,
    patched: seen.size,
    newFailures: [...seen].filter((t) => !base.has(t)).sort(compareStrings),
    fixed: [...base].filter((t) => !seen.has(t)).sort(compareStrings),
  };
}

export interface DiffScopeInput {
  entries: readonly NameStatusEntry[];
  testGlobs: readonly string[];
  scopedSourceGlobs: readonly string[];
  forbiddenGlobs?: readonly string[];
}

function scopeViolation(path: string, d: DiffScopeInput, forbidden: readonly string[]): string | null {
  if (matchesAnyGlob(path, forbidden)) return 'forbidden_path';
  if (!matchesAnyGlob(path, d.testGlobs) && !matchesAnyGlob(path, d.scopedSourceGlobs)) return 'outside_scope';
  return null;
}

/** Every changed path must lie in testGlobs ∪ scopedSourceGlobs; deletions and test renames are refused. */
export function checkDiffScope(d: DiffScopeInput): Check & { files: string[]; violations: ScopeViolation[] } {
  const forbidden = d.forbiddenGlobs ?? FORBIDDEN_GLOBS;
  const violations: ScopeViolation[] = [];
  const files = new Set<string>();
  for (const e of d.entries) {
    files.add(e.path);
    if (e.status === 'D') {
      violations.push({ path: e.path, reason: 'deleted' });
      continue;
    }
    if (e.oldPath !== undefined) {
      files.add(e.oldPath);
      const oldReason = scopeViolation(e.oldPath, d, forbidden);
      if (oldReason) violations.push({ path: e.oldPath, reason: `renamed_from_${oldReason}` });
      else if (e.status === 'R') violations.push({ path: e.oldPath, reason: 'renamed' });
    }
    const reason = scopeViolation(e.path, d, forbidden);
    if (reason) violations.push({ path: e.path, reason });
  }
  violations.sort((a, b) => compareStrings(a.path, b.path) || compareStrings(a.reason, b.reason));
  return { ok: violations.length === 0 && d.entries.length > 0, files: [...files].sort(compareStrings), violations };
}

/** True when no open PR-analysis issue shares the original issue's rule and file. */
export function isIssueResolved(prIssues: readonly SonarIssue[], original: OriginalIssue): boolean {
  return !prIssues.some((i) => i.rule === original.rule && i.file === original.file);
}

export function evaluateSonar(
  evidence: SonarEvidence | null,
  expectedRevision: string,
  original: OriginalIssue,
): Check {
  if (evidence === null) return { ok: false, reason: 'no_sonar_result' };
  const revisionOk = evidence.analysisRevision === expectedRevision;
  const issueResolved = isIssueResolved(evidence.issues, original);
  const newIssues = evidence.newViolations;
  const ok = revisionOk && issueResolved && newIssues === 0 && evidence.qualityGate === 'OK';
  const check: Check = {
    ok,
    analysisRevision: evidence.analysisRevision,
    issueResolved,
    newIssues,
    qualityGate: evidence.qualityGate,
  };
  if (evidence.waivedGateConditions && evidence.waivedGateConditions.length > 0) check.waivedGateConditions = evidence.waivedGateConditions;
  if (!revisionOk) check.reason = 'revision_mismatch';
  return check;
}

/**
 * Base-failure check over repeated runs of the single test. Every run must be an assertion failure;
 * runs that disagree mean the test is flaky.
 */
export function evaluateTestFailsOnBase(runs: readonly ProcResult[], cls: Classification = DEFAULT_CLASSIFICATION): Check {
  if (runs.length === 0) return { ok: false, reason: 'no_run' };
  const kinds = runs.map((r) => classifyRun(r, cls));
  const first = runs[0];
  const flaky = new Set(kinds).size > 1;
  const kind = flaky ? 'flaky' : kinds[0] === 'assertion-failure' ? 'assertion' : kinds[0];
  return {
    ok: !flaky && kinds[0] === 'assertion-failure',
    exitCode: first.exitCode,
    kind,
    excerpt: excerptOf(`${first.stdout}\n${first.stderr}`, cls),
  };
}

export function evaluateTestPassesOnPatch(result: ProcResult): Check {
  return { ok: !result.timedOut && result.signal === null && result.exitCode === 0, exitCode: result.exitCode };
}

/** Full suite on the patch: failures minus the baseline must be empty and the suite must complete. */
export function evaluateSuite(
  result: ProcResult,
  baselineFailures: readonly string[],
  cls: Classification = DEFAULT_CLASSIFICATION,
): Check {
  const kind = classifyRun(result, cls);
  const observed = result.exitCode === 0 && !result.timedOut ? [] : parseFailures(`${result.stdout}\n${result.stderr}`, cls);
  const diff = diffBaseline(baselineFailures, observed);
  const base = { baseline: diff.baseline, patched: diff.patched, newFailures: diff.newFailures };
  if (kind === 'timeout' || kind === 'collection-error') return { ok: false, ...base, reason: kind };
  if (kind !== 'pass' && observed.length === 0) return { ok: false, ...base, reason: 'unparseable_failure' };
  return { ok: diff.newFailures.length === 0, ...base };
}

/** Every named check is present; a check that did not run is recorded as `{ ok: false, missing: true }`. */
export function completeChecks(partial: Partial<Record<CheckName, Check>>): Record<CheckName, Check> {
  const out = {} as Record<CheckName, Check>;
  for (const name of CHECK_NAMES) out[name] = partial[name] ?? { ok: false, missing: true };
  return out;
}

export function computeVerdict(checks: Record<CheckName, Check>): 'pass' | 'fail' {
  return CHECK_NAMES.every((n) => checks[n].ok === true && checks[n].missing !== true) ? 'pass' : 'fail';
}

/** Name of the first check that did not pass, in canonical order; null when all passed. */
export function firstFailedCheck(checks: Record<CheckName, Check>): CheckName | null {
  return CHECK_NAMES.find((n) => checks[n].ok !== true) ?? null;
}

export interface ReceiptInput {
  issueKey: string;
  target: string;
  baseSha: string;
  patchSha: string;
  checks: Partial<Record<CheckName, Check>>;
  oneLineDiff: string;
  failingOutput: string;
  passingOutput: string;
  totalSec: number;
  costUsd: number;
  createdAt: string;
}

/** Same inputs, same receipt; `createdAt` is data only and never feeds the verdict. */
export function buildReceipt(i: ReceiptInput): Receipt {
  const checks = completeChecks(i.checks);
  return {
    schema: 'vigil.receipt/1',
    issueKey: i.issueKey,
    target: i.target,
    baseSha: i.baseSha,
    patchSha: i.patchSha,
    verdict: computeVerdict(checks),
    checks,
    oneLineDiff: i.oneLineDiff,
    failingOutput: i.failingOutput,
    passingOutput: i.passingOutput,
    timings: { totalSec: i.totalSec },
    costUsd: i.costUsd,
    createdAt: i.createdAt,
  };
}

/** Collapse a unified diff into `- old  + new` for the first changed hunk lines. */
export function oneLineDiff(unifiedDiff: string, maxLen = 200): string {
  const removed: string[] = [];
  const added: string[] = [];
  for (const line of unifiedDiff.split('\n')) {
    if (line.startsWith('---') || line.startsWith('+++')) continue;
    if (line.startsWith('-')) removed.push(line.slice(1).trim());
    else if (line.startsWith('+')) added.push(line.slice(1).trim());
  }
  const text = `${removed.map((l) => `- ${l}`).join(' ')}  ${added.map((l) => `+ ${l}`).join(' ')}`.trim();
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

export interface VerifyContext {
  target: Target;
  issueKey: string;
  original: OriginalIssue;
  baseSha: string;
  patchSha: string;
  /** Checkout of baseSha with only the new test file applied. */
  baseDir: string;
  /** Checkout of patchSha. */
  patchDir: string;
  testFile: string;
  scopedSourceGlobs: string[];
  costUsd: number;
  /** Unified diff of the source change, for the receipt's one-liner. */
  sourceDiff: string;
  runCommand: (cwd: string, command: string[], timeoutSec: number) => Promise<ProcResult>;
  diffEntries: (from: string, to: string) => Promise<NameStatusEntry[]>;
  sonarEvidence: () => Promise<SonarEvidence>;
  now: () => number;
}

function output(r: ProcResult): string {
  return `${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`.trim();
}

/**
 * Thin runner. Checks run in the doc's order and stop at the first failure, so later checks are
 * recorded as missing (ok: false) and no further time or Sonar quota is spent.
 */
export async function runVerification(c: VerifyContext): Promise<Receipt> {
  const started = c.now();
  const t = c.target;
  const cls = t.classification;
  const single = expandCommand(t.singleTestCommand, { testFile: c.testFile });
  const checks: Partial<Record<CheckName, Check>> = {};
  let failingOutput = '';
  let passingOutput = '';

  const finish = (): Receipt =>
    buildReceipt({
      issueKey: c.issueKey,
      target: t.name,
      baseSha: c.baseSha,
      patchSha: c.patchSha,
      checks,
      oneLineDiff: oneLineDiff(c.sourceDiff),
      failingOutput,
      passingOutput,
      totalSec: Math.round((c.now() - started) / 1000),
      costUsd: c.costUsd,
      createdAt: new Date(c.now()).toISOString(),
    });

  // Twice on purpose: two disagreeing runs mean a flaky test.
  const baseRuns = [
    await c.runCommand(c.baseDir, single, t.limits.testTimeoutSec),
    await c.runCommand(c.baseDir, single, t.limits.testTimeoutSec),
  ];
  failingOutput = output(baseRuns[0]);
  checks.testFailsOnBase = evaluateTestFailsOnBase(baseRuns, cls);
  if (!checks.testFailsOnBase.ok) return finish();

  const patchRun = await c.runCommand(c.patchDir, single, t.limits.testTimeoutSec);
  passingOutput = output(patchRun);
  checks.testPassesOnPatch = evaluateTestPassesOnPatch(patchRun);
  if (!checks.testPassesOnPatch.ok) return finish();

  const suite = await c.runCommand(c.patchDir, [...t.testCommand], t.limits.testTimeoutSec);
  checks.suiteNoNewFailures = evaluateSuite(suite, t.baselineFailures, cls);
  if (!checks.suiteNoNewFailures.ok) return finish();

  const entries = await c.diffEntries(c.baseSha, c.patchSha);
  checks.diffScope = checkDiffScope({ entries, testGlobs: t.testGlobs, scopedSourceGlobs: c.scopedSourceGlobs });
  if (!checks.diffScope.ok) return finish();

  try {
    checks.sonar = evaluateSonar(await c.sonarEvidence(), c.patchSha, c.original);
  } catch (e) {
    checks.sonar = { ok: false, reason: 'sonar_error', error: (e as Error).name };
  }
  return finish();
}
