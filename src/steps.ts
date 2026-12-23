import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { assertNoSecrets, matchesAnyGlob } from './config.ts';
import type { Target } from './config.ts';
import { collectSecrets } from './events.ts';
import type { EventLog } from './events.ts';
import {
  GitError,
  branchExists,
  branchHasCommits,
  commitAs,
  diffNameStatus,
  diffNames,
  resetAndClean,
  revParse,
  worktreeAdd,
  worktreeList,
  worktreePrune,
} from './git.ts';
import type { Author } from './git.ts';
import { atomicWriteJson, isTerminal, PROGRESS_STATES } from './ledger.ts';
import type { Ledger, LedgerEntry, ProgressState, RunState } from './ledger.ts';
import { buildChildEnv } from './procs.ts';
import type { ProcResult, Run } from './procs.ts';
import { entryFromIssue, pickFinding } from './scout.ts';
import { buildScannerArgs, parseReportTask, SonarAuthError } from './sonar.ts';
import type { SonarClient } from './sonar.ts';
import { guardPaths, scopedSourceGlobs, writeInstructions } from './tirion.ts';
import type { RunTirionOutcome, TirionCommandOptions } from './tirion.ts';
import { REVIEWER_VETO, runReview } from './reviewer.ts';
import type { ReviewerPolicy, ReviewInput } from './reviewer.ts';
import { classifyRun, expandCommand, firstFailedCheck, oneLineDiff, runVerification } from './verifier.ts';
import type { CheckName, Receipt, SonarEvidence, VerifyContext } from './verifier.ts';

export type StepStatus = 'ok' | 'halted';

export interface StepOutcome {
  status: StepStatus;
  reason?: string;
  /** Issue key the step worked on (scout sets it). */
  key?: string;
}

/** Aborts the whole run (credentials rejected, configuration broken); the entry is left as it was. */
export class FatalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FatalError';
  }
}

export type TirionRunner = (o: TirionCommandOptions & { env: Record<string, string | undefined> }) => Promise<RunTirionOutcome>;
export type SonarLike = Pick<SonarClient, 'searchIssues' | 'getQualityGate' | 'getNewViolations' | 'waitForTask' | 'getAnalysisRevision'>;

export interface PrResult {
  number: number;
  url: string;
}

/** Crash-point hook for the kill -9 rehearsal (VIGIL_CRASH_AT); null disables it. */
export interface CrashHooks {
  crashAt: (point: import('./crash.ts').CrashPoint) => void;
}

export interface StepDeps {
  /** Fires the requested VIGIL_CRASH_AT point, if any. */
  crash?: CrashHooks;
  target: Target;
  /** Repository root: `.work/` lives here. */
  cwd: string;
  /** `runs/<timestamp>` of the current run. */
  runDir: string;
  ledger: Ledger;
  runState: RunState;
  events: EventLog;
  env: Record<string, string | undefined>;
  run: Run;
  tirion: TirionRunner;
  sonar: SonarLike;
  sonarOrg: string;
  now: () => number;
  author: Author;
  model: string;
  /** Charged when Tirion's result-json carries no cost. */
  estimatedTirionCostUsd: number;
  sonarDeadlineMs: number;
  /** Optional extra "already has a PR/branch" check, on top of the local branch lookup. */
  isTaken?: (branch: string) => Promise<boolean>;
  /** The only place that pushes; absent means the pipeline stops at `verified`. */
  openPr?: (entry: LedgerEntry, receipt: Receipt) => Promise<PrResult>;
}

const MAX_TEST_ATTEMPTS = 2;
const FAILURE_EXCERPT_CHARS = 4000;
const SCANNER_TIMEOUT_MS = 900_000;

// ---------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------

const rank = (s: ProgressState): number => PROGRESS_STATES.indexOf(s);

export function repoDir(d: StepDeps): string {
  return join(d.cwd, '.work', d.target.name, '_repo');
}

function workRoot(d: StepDeps): string {
  return join(d.cwd, '.work');
}

function childEnv(d: StepDeps): Record<string, string | undefined> {
  const tmp = join(workRoot(d), 'tmp');
  mkdirSync(tmp, { recursive: true });
  return buildChildEnv(d.env, tmp);
}

async function git(d: StepDeps, cwd: string, args: string[]): Promise<string> {
  const result = await d.run({
    command: ['git', ...args],
    cwd,
    env: { ...d.env, GIT_TERMINAL_PROMPT: '0' },
    timeoutMs: 300_000,
  });
  if (result.exitCode !== 0) throw new GitError(args, result);
  return result.stdout;
}

function outputOf(r: ProcResult): string {
  return `${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`.trim();
}

function tail(text: string): string {
  return text.length > FAILURE_EXCERPT_CHARS ? text.slice(text.length - FAILURE_EXCERPT_CHARS) : text;
}

/**
 * Decide whether a step has anything to do. Terminal entries halt the run; entries already past
 * the step's target state make it a no-op (that is what makes every step idempotent).
 */
function gate(e: LedgerEntry, from: ProgressState, to: ProgressState): StepOutcome | null {
  if (isTerminal(e.state)) return { status: 'halted', reason: e.state, key: e.issueKey };
  if (rank(e.state) >= rank(to)) return { status: 'ok', key: e.issueKey };
  if (rank(e.state) < rank(from)) throw new Error(`step ${to} ran out of order: ${e.issueKey} is ${e.state}`);
  return null;
}

function halted(e: LedgerEntry, reason: string): StepOutcome {
  return { status: 'halted', reason, key: e.issueKey };
}

function finding(e: LedgerEntry) {
  return { issueKey: e.issueKey, rule: e.rule, file: e.file, line: e.line, message: e.message };
}

function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/g, '_');
}

function trailersOf(d: StepDeps): string[] {
  return d.target.contribution.commitTrailers;
}

/** Skip the entry when the budget is spent; callers stop before the next Tirion call. */
function budgetStop(d: StepDeps, e: LedgerEntry): StepOutcome | null {
  if (d.ledger.capsReached() !== 'budget') return null;
  d.events.append('cap.budget', { issueKey: e.issueKey, spentUsd: d.ledger.run.spentUsd });
  d.ledger.skip(e.issueKey, 'budget');
  return halted(e, 'budget');
}

interface TirionCall {
  mode: 'test' | 'fix';
  allowedGlobs: string[];
  readOnlyGlobs: string[];
  testCommand: string;
  lastFailure?: string;
  /** 1-based counter used in file names. */
  n: number;
}

/** One headless Tirion run in the entry's worktree; spend and session id are checkpointed afterwards. */
async function callTirion(d: StepDeps, e: LedgerEntry, c: TirionCall): Promise<void> {
  const root = workRoot(d);
  const instructionsFile = writeInstructions(root, d.target.name, {
    mode: c.mode,
    finding: finding(e),
    testCommand: c.testCommand,
    allowedGlobs: c.allowedGlobs,
    readOnlyGlobs: c.readOnlyGlobs,
    lastFailure: c.lastFailure,
  });
  const promptFile = join(root, 'instructions', `${safeName(d.target.name)}-${safeName(e.issueKey)}-${c.mode}-prompt.md`);
  const task =
    c.mode === 'test'
      ? `Write a regression test that fails because of ${e.rule} at ${e.file}. Follow the instructions file.`
      : `Fix ${e.rule} at ${e.file} so the failing regression test passes. Follow the instructions file.`;
  writeFileSync(promptFile, `${task}\n`);
  const resultFile = join(d.runDir, 'tirion', `${safeName(e.issueKey)}-${c.mode}-${c.n}.json`);
  mkdirSync(dirname(resultFile), { recursive: true });
  const before = d.ledger.require(e.issueKey).tirion;
  const sessionId = before?.sessionId ?? undefined;
  d.events.append('tirion.started', { issueKey: e.issueKey, mode: c.mode, n: c.n, resume: sessionId !== undefined });
  const outcome = await d.tirion({
    promptFile,
    cwd: join(d.cwd, e.worktree),
    resultFile,
    timeoutSec: d.target.limits.tirionTimeoutSec,
    model: d.model,
    instructionsFile,
    resumeId: sessionId,
    env: childEnv(d),
  });
  const cost = outcome.result?.costUsd ?? d.estimatedTirionCostUsd;
  d.ledger.addSpend(cost);
  const rounds = d.ledger.require(e.issueKey).tirion?.rounds ?? 0;
  d.ledger.update(e.issueKey, {
    tirion: {
      sessionId: outcome.result?.sessionId ?? before?.sessionId ?? null,
      rounds,
      costUsd: (before?.costUsd ?? 0) + cost,
    },
  });
  d.events.append('tirion.finished', {
    issueKey: e.issueKey,
    mode: c.mode,
    exitCode: outcome.proc.exitCode,
    timedOut: outcome.proc.timedOut,
    claimedSuccess: outcome.result?.succeeded ?? false,
    parseError: outcome.parseError,
    costUsd: cost,
  });
}

function runSingleTest(d: StepDeps, cwd: string, testFile: string): Promise<ProcResult> {
  return d.run({
    command: expandCommand(d.target.singleTestCommand, { testFile }),
    cwd,
    env: childEnv(d),
    timeoutMs: d.target.limits.testTimeoutSec * 1000,
  });
}

// ---------------------------------------------------------------------------------------------
// Scout
// ---------------------------------------------------------------------------------------------

/** Pick one finding (or reuse the one this run already chose) and checkpoint it as `scouted`. */
export async function scoutStep(d: StepDeps): Promise<StepOutcome> {
  const current = d.runState.snapshot.current;
  const existing = current === null ? undefined : d.ledger.get(current);
  if (existing && !isTerminal(existing.state)) return { status: 'ok', key: existing.issueKey };

  const cap = d.ledger.capsReached();
  if (cap) return { status: 'halted', reason: cap };

  const [again] = d.ledger.resumable(d.target.name);
  if (again) {
    if (again.state === 'failed') d.ledger.reopenFailed(again.issueKey);
    d.runState.setCurrent(again.issueKey);
    d.events.append('scout.resumed', { issueKey: again.issueKey, state: d.ledger.require(again.issueKey).state });
    return { status: 'ok', key: again.issueKey };
  }

  const issues = await d.sonar.searchIssues(d.target.sonarProjectKey);
  const repo = repoDir(d);
  const picked = await pickFinding(issues, {
    target: d.target,
    isAttempted: (k) => d.ledger.isAttempted(k),
    isTaken: async (i) => {
      const branch = entryFromIssue(i, d.target).branch;
      // A leftover local branch at the base commit is not work: the worktree step reuses it. Only a
      // branch that actually has commits means someone already worked on this finding.
      if (existsSync(join(repo, '.git')) && (await branchHasCommits(repo, branch, `origin/${d.target.baseBranch}`, d.run))) {
        d.events.append('scout.skipped_taken', { issueKey: i.key, branch });
        return true;
      }
      if (d.isTaken && (await d.isTaken(branch))) {
        d.events.append('scout.skipped_taken', { issueKey: i.key, branch });
        return true;
      }
      return false;
    },
  });
  if (!picked) return { status: 'halted', reason: 'no_candidate' };
  const entry = d.ledger.addCandidate(entryFromIssue(picked, d.target));
  d.ledger.transition(entry.issueKey, 'scouted', {}, 'chosen');
  d.runState.setCurrent(entry.issueKey);
  d.events.append('scout.picked', { issueKey: entry.issueKey, rule: entry.rule, file: entry.file, severity: entry.severity });
  d.crash?.crashAt('scouted');
  return { status: 'ok', key: entry.issueKey };
}

// ---------------------------------------------------------------------------------------------
// Worktree
// ---------------------------------------------------------------------------------------------

async function resolveBase(d: StepDeps, repo: string): Promise<string> {
  if (!existsSync(join(repo, '.git'))) {
    mkdirSync(dirname(repo), { recursive: true });
    await git(d, d.cwd, ['clone', '--quiet', d.target.cloneUrl, repo]);
  }
  await git(d, repo, ['fetch', '--quiet', 'origin', d.target.baseBranch]);
  return revParse(repo, `origin/${d.target.baseBranch}`, d.run);
}

function samePath(a: string, b: string): boolean {
  const real = (p: string): string => (existsSync(p) ? realpathSync(p) : resolve(p));
  return real(a) === real(b);
}

/** `scouted → worktree_ready`: reconcile what is on disk with git's registry, then (re)create the worktree at `baseSha`. */
export async function worktreeStep(entry: LedgerEntry, d: StepDeps): Promise<StepOutcome> {
  const e = d.ledger.require(entry.issueKey);
  const skip = gate(e, 'scouted', 'worktree_ready');
  if (skip) return skip;

  const repo = repoDir(d);
  const baseSha = e.baseSha ?? (await resolveBase(d, repo));
  if (!e.baseSha) d.ledger.update(e.issueKey, { baseSha });
  const wt = join(d.cwd, e.worktree);

  if (await branchExists(repo, e.branch, d.run)) {
    const tip = await revParse(repo, e.branch, d.run);
    if (tip !== baseSha) {
      d.ledger.withhold(e.issueKey, 'branch_has_commits', 'worktree');
      return halted(e, 'branch_has_commits');
    }
  }

  const dirExists = existsSync(wt);
  const registered = dirExists && (await worktreeList(repo, d.run)).some((w) => samePath(w.path, wt));
  if (registered) {
    await resetAndClean(wt, baseSha, d.run);
    d.events.append('worktree.reused', { issueKey: e.issueKey });
  } else {
    if (dirExists) rmSync(wt, { recursive: true, force: true });
    await worktreePrune(repo, d.run);
    mkdirSync(dirname(wt), { recursive: true });
    await worktreeAdd(repo, wt, e.branch, baseSha, d.run);
    d.events.append('worktree.created', { issueKey: e.issueKey, recreated: dirExists });
  }
  d.ledger.transition(e.issueKey, 'worktree_ready', { baseSha });
  d.crash?.crashAt('worktree_created');
  return { status: 'ok', key: e.issueKey };
}

// ---------------------------------------------------------------------------------------------
// Test
// ---------------------------------------------------------------------------------------------

function commitMessage(kind: 'test' | 'fix', e: LedgerEntry): string {
  return kind === 'test'
    ? `test: regression test for ${e.rule} in ${e.file} (${e.issueKey})`
    : `fix: ${e.rule} in ${e.file} (${e.issueKey})`;
}

/** `worktree_ready → test_written`: Tirion writes a test, the path guard confines it, a sanity run must fail on base. */
export async function testStep(entry: LedgerEntry, d: StepDeps): Promise<StepOutcome> {
  const e = d.ledger.require(entry.issueKey);
  const skip = gate(e, 'worktree_ready', 'test_written');
  if (skip) return skip;
  const wt = join(d.cwd, e.worktree);
  const baseSha = e.baseSha as string;
  const cls = d.target.classification;

  // A test commit that landed before the crash is adopted, after the same sanity check.
  const head = await revParse(wt, 'HEAD', d.run);
  if (head !== baseSha) {
    const names = await diffNames(wt, baseSha, head, d.run);
    if (names.length === 0 || !names.every((n) => matchesAnyGlob(n, d.target.testGlobs))) {
      d.ledger.withhold(e.issueKey, 'unexpected_commits', 'test');
      return halted(e, 'unexpected_commits');
    }
    const sanity = await runSingleTest(d, wt, names[0]);
    if (classifyRun(sanity, cls) !== 'assertion-failure') {
      d.ledger.withhold(e.issueKey, 'no_failing_test', 'test');
      return halted(e, 'no_failing_test');
    }
    d.crash?.crashAt('test_committed');
    d.ledger.transition(e.issueKey, 'test_written', { testSha: head, testFile: names[0] }, 'adopted existing commit');
    return { status: 'ok', key: e.issueKey };
  }

  let lastFailure: string | undefined;
  for (let attempt = 1; attempt <= MAX_TEST_ATTEMPTS; attempt++) {
    const stop = budgetStop(d, e);
    if (stop) return stop;
    d.crash?.crashAt('tirion_test_started');
    await callTirion(d, e, {
      mode: 'test',
      allowedGlobs: d.target.testGlobs,
      readOnlyGlobs: d.target.sourceGlobs,
      testCommand: d.target.singleTestCommand.join(' '),
      lastFailure,
      n: attempt,
    });
    const guard = await guardPaths({ cwd: wt, allowedGlobs: d.target.testGlobs, run: d.run });
    if (guard.violations.length > 0) {
      d.events.append('guard.violation', { issueKey: e.issueKey, step: 'test', paths: guard.violations });
      lastFailure = `Edits outside the allowed test paths were reverted: ${guard.violations.join(', ')}`;
      continue;
    }
    const testFile = guard.changed[0];
    if (testFile === undefined) {
      lastFailure = 'No test file was created or changed.';
      continue;
    }
    const sanity = await runSingleTest(d, wt, testFile);
    if (classifyRun(sanity, cls) === 'assertion-failure') {
      const testSha = await commitAs(wt, commitMessage('test', e), d.author, d.run, [], trailersOf(d));
      d.crash?.crashAt('test_committed');
      d.ledger.transition(e.issueKey, 'test_written', { testSha, testFile });
      return { status: 'ok', key: e.issueKey };
    }
    lastFailure = tail(outputOf(sanity));
    d.events.append('test.sanity_failed', { issueKey: e.issueKey, attempt, kind: classifyRun(sanity, cls), exitCode: sanity.exitCode, excerpt: tail(outputOf(sanity)) });
    await resetAndClean(wt, baseSha, d.run);
  }
  d.ledger.withhold(e.issueKey, 'no_failing_test', 'test');
  return halted(e, 'no_failing_test');
}

// ---------------------------------------------------------------------------------------------
// Fix
// ---------------------------------------------------------------------------------------------

/** `test_written → fix_ok`: at most `maxFixRounds` resumed Tirion rounds; the round counter is checkpointed before each call. */
export async function fixStep(entry: LedgerEntry, d: StepDeps): Promise<StepOutcome> {
  const e = d.ledger.require(entry.issueKey);
  const skip = gate(e, 'test_written', 'fix_ok');
  if (skip) return skip;
  const wt = join(d.cwd, e.worktree);
  const testFile = e.testFile as string;
  const testSha = e.testSha as string;
  const scoped = scopedSourceGlobs(e.file, d.target.sourceGlobs);
  if (scoped.length === 0) {
    d.ledger.withhold(e.issueKey, 'out_of_scope', 'fix');
    return halted(e, 'out_of_scope');
  }
  const commitFix = async (): Promise<StepOutcome> => {
    const patchSha = await commitAs(wt, commitMessage('fix', e), d.author, d.run, [], trailersOf(d));
    d.crash?.crashAt('fix_committed');
    d.ledger.transition(e.issueKey, 'fix_ok', { patchSha });
    return { status: 'ok', key: e.issueKey };
  };

  // Reconcile with whatever an interrupted attempt left behind.
  const head = await revParse(wt, 'HEAD', d.run);
  const pre = await guardPaths({ cwd: wt, allowedGlobs: scoped, run: d.run });
  let last = await runSingleTest(d, wt, testFile);
  if (classifyRun(last, d.target.classification) === 'pass') {
    if (head !== testSha) {
      d.ledger.transition(e.issueKey, 'fix_ok', { patchSha: head }, 'adopted existing commit');
      return { status: 'ok', key: e.issueKey };
    }
    if (pre.changed.length > 0) return commitFix();
    d.ledger.withhold(e.issueKey, 'test_passes_without_fix', 'fix');
    return halted(e, 'test_passes_without_fix');
  }
  if (head !== testSha) await resetAndClean(wt, testSha, d.run);

  const maxRounds = d.target.limits.maxFixRounds;
  let rounds = e.tirion?.rounds ?? 0;
  let lastFailure = tail(outputOf(last));
  while (rounds < maxRounds) {
    const stop = budgetStop(d, e);
    if (stop) return stop;
    rounds += 1;
    const current = d.ledger.require(e.issueKey).tirion;
    d.ledger.update(e.issueKey, { tirion: { sessionId: current?.sessionId ?? null, costUsd: current?.costUsd ?? 0, rounds } });
    await callTirion(d, e, {
      mode: 'fix',
      allowedGlobs: scoped,
      readOnlyGlobs: d.target.testGlobs,
      testCommand: expandCommand(d.target.singleTestCommand, { testFile }).join(' '),
      lastFailure,
      n: rounds,
    });
    const guard = await guardPaths({ cwd: wt, allowedGlobs: scoped, run: d.run });
    if (guard.violations.length > 0) {
      d.events.append('guard.violation', { issueKey: e.issueKey, step: 'fix', paths: guard.violations });
      lastFailure = `Edits outside the allowed source paths were reverted: ${guard.violations.join(', ')}`;
      continue;
    }
    last = await runSingleTest(d, wt, testFile);
    if (classifyRun(last, d.target.classification) === 'pass' && guard.changed.length > 0) return commitFix();
    lastFailure = tail(outputOf(last));
  }
  d.ledger.withhold(e.issueKey, 'fix_failed', 'fix');
  return halted(e, 'fix_failed');
}

// ---------------------------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------------------------

const CHECK_REASONS: Record<CheckName, string> = {
  testFailsOnBase: 'no_failing_test',
  testPassesOnPatch: 'fix_not_effective',
  suiteNoNewFailures: 'regression',
  diffScope: 'diff_scope',
  sonar: 'sonar_check_failed',
};

/** Why a failing receipt withholds the entry: the first failed check, with flaky and timeout told apart. */
export function withheldReason(r: Receipt): string {
  const failed = firstFailedCheck(r.checks);
  if (failed === null) return 'verification_failed';
  if (failed === 'testFailsOnBase' && r.checks.testFailsOnBase.kind === 'flaky') return 'flaky';
  if (failed === 'sonar' && r.checks.sonar.error === 'SonarTimeoutError') return 'sonar_timeout';
  return CHECK_REASONS[failed];
}

function receiptFile(d: StepDeps, key: string): string {
  return join(d.runDir, 'receipts', `${safeName(key)}.json`);
}

/** A receipt for this exact patch, from this or an earlier run; anything else is ignored. */
function existingReceipt(d: StepDeps, e: LedgerEntry): { receipt: Receipt; file: string } | null {
  const candidates = [e.receiptPath ? join(d.cwd, e.receiptPath) : null, receiptFile(d, e.issueKey)];
  for (const file of candidates) {
    if (file === null || !existsSync(file)) continue;
    try {
      const r = JSON.parse(readFileSync(file, 'utf8')) as Receipt;
      if (r.schema === 'vigil.receipt/1' && r.patchSha === e.patchSha && r.issueKey === e.issueKey) return { receipt: r, file };
    } catch {
      // An unreadable receipt is simply recomputed.
    }
  }
  return null;
}

async function addDetached(d: StepDeps, repo: string, dir: string, sha: string): Promise<void> {
  rmSync(dir, { recursive: true, force: true });
  await worktreePrune(repo, d.run);
  mkdirSync(dirname(dir), { recursive: true });
  await git(d, repo, ['worktree', 'add', '--detach', '--force', dir, sha]);
}

async function dropDetached(d: StepDeps, repo: string, dir: string): Promise<void> {
  rmSync(dir, { recursive: true, force: true });
  await worktreePrune(repo, d.run);
}

const COVERAGE_METRICS = /^new_(coverage|line_coverage|branch_coverage|conditions_to_cover|lines_to_cover|uncovered_lines|uncovered_conditions)$/;
function isCoverageMetric(key: string): boolean {
  return COVERAGE_METRICS.test(key);
}
/**
 * A target's own test coverage is not something Vigil's fix can change: the scan carries no coverage
 * report, so the new-code coverage condition always fails. It is waived (and recorded as waived in
 * the receipt); every other failed condition still fails the gate.
 */
export function effectiveGateStatus(gate: { status: string; failedConditions: string[] }): string {
  if (gate.status !== 'ERROR') return gate.status;
  return gate.failedConditions.length > 0 && gate.failedConditions.every(isCoverageMetric) ? 'OK' : gate.status;
}

/** Scan the patch as a pull request analysis and gather what the verifier's sonar check needs. */
async function collectSonarEvidence(d: StepDeps, e: LedgerEntry, patchDir: string): Promise<SonarEvidence> {
  const projectKey = d.target.sonarProjectKey;
  const args = buildScannerArgs({
    projectKey,
    organization: d.sonarOrg,
    patchSha: e.patchSha as string,
    baseBranch: d.target.baseBranch,
    pullRequestKey: e.issueKey,
    pullRequestBranch: e.branch,
  });
  const scan = await d.run({ command: ['sonar-scanner', ...args], cwd: patchDir, env: childEnv(d), timeoutMs: SCANNER_TIMEOUT_MS });
  if (scan.exitCode !== 0) throw new Error(`sonar-scanner exited with ${scan.exitCode}`);
  const task = parseReportTask(readFileSync(join(patchDir, '.scannerwork', 'report-task.txt'), 'utf8'));
  if (!task.ceTaskId) throw new Error('scanner report has no ceTaskId');
  const ce = await d.sonar.waitForTask(task.ceTaskId, { deadlineMs: d.sonarDeadlineMs });
  const analysisRevision = ce.analysisId ? await d.sonar.getAnalysisRevision(projectKey, ce.analysisId, e.issueKey) : null;
  const gate = await d.sonar.getQualityGate(projectKey, e.issueKey);
  return {
    analysisRevision,
    qualityGate: effectiveGateStatus(gate),
    waivedGateConditions: gate.status === 'OK' ? [] : gate.failedConditions.filter(isCoverageMetric),
    issues: await d.sonar.searchIssues(projectKey, e.issueKey),
    newViolations: await d.sonar.getNewViolations(projectKey, e.issueKey),
  };
}

async function produceReceipt(d: StepDeps, e: LedgerEntry): Promise<Receipt> {
  const repo = repoDir(d);
  const base = join(d.cwd, '.work', d.target.name, '_verify', safeName(e.issueKey), 'base');
  const patch = join(d.cwd, '.work', d.target.name, '_verify', safeName(e.issueKey), 'patch');
  const testSha = e.testSha as string;
  const patchSha = e.patchSha as string;
  let authFailure = false;
  try {
    // Fresh checkouts: base plus only the new test, and the patch itself.
    await addDetached(d, repo, base, testSha);
    await addDetached(d, repo, patch, patchSha);
    const ctx: VerifyContext = {
      target: d.target,
      issueKey: e.issueKey,
      original: { rule: e.rule, file: e.file },
      baseSha: e.baseSha as string,
      patchSha,
      baseDir: base,
      patchDir: patch,
      testFile: e.testFile as string,
      scopedSourceGlobs: scopedSourceGlobs(e.file, d.target.sourceGlobs),
      costUsd: e.tirion?.costUsd ?? 0,
      sourceDiff: await git(d, repo, ['diff', '--no-color', testSha, patchSha]),
      runCommand: (cwd, command, timeoutSec) =>
        d.run({ command, cwd, env: childEnv(d), timeoutMs: timeoutSec * 1000 }),
      diffEntries: (from, to) => diffNameStatus(repo, from, to, d.run),
      sonarEvidence: async () => {
        try {
          return await collectSonarEvidence(d, e, patch);
        } catch (err) {
          authFailure = err instanceof SonarAuthError;
          d.events.append('sonar.check_error', { issueKey: e.issueKey, name: (err as Error).name, message: String((err as Error).message).slice(0, 600) });
          throw err;
        }
      },
      now: d.now,
    };
    d.crash?.crashAt('suite_started');
    const receipt = await runVerification(ctx);
    if (authFailure) throw new FatalError('Sonar rejected the credentials');
    return receipt;
  } finally {
    await dropDetached(d, repo, base);
    await dropDetached(d, repo, patch);
  }
}

/** `fix_ok → verified`: deterministic receipt in fresh checkouts; a failing check withholds the entry with its reason. */
export async function verifyStep(entry: LedgerEntry, d: StepDeps): Promise<StepOutcome> {
  const e = d.ledger.require(entry.issueKey);
  const skip = gate(e, 'fix_ok', 'verified');
  if (skip) return skip;
  const found = existingReceipt(d, e);
  let receipt = found?.receipt;
  let file = found?.file ?? receiptFile(d, e.issueKey);
  if (!receipt) {
    receipt = await produceReceipt(d, e);
    file = receiptFile(d, e.issueKey);
    assertNoSecrets(JSON.stringify(receipt), collectSecrets(d.env));
    atomicWriteJson(file, receipt);
  }
  const receiptPath = relative(d.cwd, file);
  d.events.append('verify.receipt', { issueKey: e.issueKey, verdict: receipt.verdict, receiptPath });
  if (receipt.verdict === 'pass') {
    d.ledger.transition(e.issueKey, 'verified', { receiptPath });
    return { status: 'ok', key: e.issueKey };
  }
  const reason = withheldReason(receipt);
  d.ledger.update(e.issueKey, { receiptPath });
  d.ledger.withhold(e.issueKey, reason, 'verify');
  return halted(e, reason);
}

// ---------------------------------------------------------------------------------------------
// PR
// ---------------------------------------------------------------------------------------------

/** `verified → pr_opened`, but a veto-only reviewer pass runs first when the target enables it. It can only withhold. */
export async function reviewStep(entry: LedgerEntry, d: StepDeps): Promise<StepOutcome> {
  const e = d.ledger.require(entry.issueKey);
  const skip = gate(e, 'verified', 'pr_opened');
  if (skip) return skip;
  const policy: ReviewerPolicy = d.target.reviewer ?? { enabled: false };
  const reviewDir = join(d.runDir, 'review');
  const promptFile = join(reviewDir, `${safeName(e.issueKey)}.md`);
  const resultFile = join(reviewDir, `${safeName(e.issueKey)}.result.json`);
  const runTirion = async (promptText: string) => {
    mkdirSync(reviewDir, { recursive: true });
    writeFileSync(promptFile, promptText, 'utf8');
    const outcome = await d.tirion({
      promptFile,
      cwd: d.cwd,
      resultFile,
      timeoutSec: d.target.limits.tirionTimeoutSec,
      model: d.model,
      env: childEnv(d),
    });
    // The reviewer's reply is the result JSON's text-ish field; tolerant of spelling, like parseTirionResult.
    let text = '';
    try {
      const j = JSON.parse(readFileSync(resultFile, 'utf8')) as Record<string, unknown>;
      text = [j.text, j.message, j.result, j.summary, j.content].find((v): v is string => typeof v === 'string') ?? '';
    } catch {
      text = '';
    }
    const costUsd = outcome.result?.costUsd ?? 0;
    return { text, costUsd };
  };
  const receipt = existingReceipt(d, e)?.receipt;
  const input: ReviewInput = {
    issue: { rule: e.rule, file: e.file, line: e.line, message: e.message },
    diff: receipt?.oneLineDiff ?? '',
    testSource: '',
    receipt: { checks: (receipt?.checks ?? {}) as ReviewInput['receipt']['checks'] },
  };
  if (!policy.enabled) return { status: 'ok', key: e.issueKey, reason: 'reviewer_disabled' };
  const review = await runReview({ runTirion, now: d.now, secrets: collectSecrets(d.env) }, input, policy);
  d.events.append('review.finished', {
    issueKey: e.issueKey,
    verdict: review.verdict.ok ? review.verdict.verdict : 'no_verdict',
    action: review.decision.action,
    costUsd: review.costUsd,
    reasons: review.verdict.ok ? review.verdict.reasons : [review.verdict.error],
  });
  if (review.decision.action === 'withhold') {
    d.ledger.withhold(e.issueKey, REVIEWER_VETO, 'review');
    return halted(e, REVIEWER_VETO);
  }
  return { status: 'ok', key: e.issueKey, reason: 'review_proceeded' };
}

/** `verified → pr_opened`, only through the injected `openPr` and only for a passing receipt that matches the branch head. */
export async function prStep(entry: LedgerEntry, d: StepDeps): Promise<StepOutcome> {
  const e = d.ledger.require(entry.issueKey);
  const skip = gate(e, 'verified', 'pr_opened');
  if (skip) return skip;
  if (!d.openPr) return { status: 'ok', reason: 'pr_not_configured', key: e.issueKey };
  if (d.ledger.capsReached() === 'max_prs') {
    d.events.append('cap.max_prs', { issueKey: e.issueKey });
    return halted(e, 'max_prs');
  }
  const receipt = existingReceipt(d, e)?.receipt;
  if (!receipt || receipt.verdict !== 'pass') {
    d.ledger.withhold(e.issueKey, 'no_passing_receipt', 'pr');
    return halted(e, 'no_passing_receipt');
  }
  if ((await revParse(join(d.cwd, e.worktree), 'HEAD', d.run)) !== e.patchSha) {
    d.ledger.withhold(e.issueKey, 'branch_head_mismatch', 'pr');
    return halted(e, 'branch_head_mismatch');
  }
  let pr: PrResult;
  try {
    pr = await d.openPr(e, receipt);
  } catch (err) {
    d.events.append('pr.error', { issueKey: e.issueKey, error: (err as Error).name });
    return halted(e, 'pr_failed');
  }
  d.crash?.crashAt('pr_created');
  d.ledger.recordPr(e.issueKey, pr);
  d.events.append('pr.opened', { issueKey: e.issueKey, number: pr.number });
  return { status: 'ok', key: e.issueKey };
}
