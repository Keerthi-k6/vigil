import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Target } from './config.ts';
import { collectSecrets, redactString, redactValue } from './events.ts';
import type { EventLog } from './events.ts';
import {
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
import { atomicWriteJson } from './ledger.ts';
import type { BabysitRecord, Ledger, LedgerEntry } from './ledger.ts';
import { buildChildEnv } from './procs.ts';
import type { Run } from './procs.ts';
import { buildScannerArgs, parseReportTask, SonarAuthError } from './sonar.ts';
import { effectiveGateStatus, withheldReason } from './steps.ts';
import type { SonarLike, TirionRunner } from './steps.ts';
import { guardPaths, REPAIR_OUTPUT_MAX_CHARS, sanitizeText, scopedSourceGlobs, writeInstructions } from './tirion.ts';
import { compareStrings } from './util.ts';
import { expandCommand, runVerification } from './verifier.ts';
import type { Receipt, SonarEvidence, VerifyContext } from './verifier.ts';

/** A pull request gets at most this many repair rounds, counted across nights. */
export const MAX_REPAIR_ROUNDS = 2;

/** `reason` of the checkpoint written before Tirion runs; a later call that finds it resumes that round. */
const REPAIRING = 'repair_in_progress';
const NETWORK_TIMEOUT_MS = 120_000;
const SCANNER_TIMEOUT_MS = 900_000;
const MAX_LOG_RUNS = 3;
const MAX_SONAR_MESSAGES = 20;
const NAME_MAX_CHARS = 120;
const FAILED_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED']);
const FAILED_STATES = new Set(['FAILURE', 'ERROR']);
const PENDING_STATES = new Set(['PENDING', 'EXPECTED']);
const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;
const HEX_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const BRANCH = /^\w[\w./-]*$/;
const RUN_ID = /\/actions\/runs\/(\d+)/;

export interface BabysitSummary {
  /** Open pull requests looked at in this call. */
  observed: number;
  green: number;
  pending: number;
  repaired: number;
  gaveUp: number;
  /** Tirion spend of this call; it is also added to the ledger's run budget. */
  spentUsd: number;
}

export interface BabysitVerifyInput {
  /** The ledger entry of the pull request (carries baseSha, testSha, testFile, rule and file). */
  entry: LedgerEntry;
  /** The repair commit to verify. */
  patchSha: string;
}

/** Deterministic re-verification of a repair commit; resolves to a receipt whose verdict decides the push. */
export type BabysitVerifier = (i: BabysitVerifyInput) => Promise<Receipt>;

export interface BabysitOptions {
  /** Repository root; `.work/` lives here. */
  cwd: string;
  /** `runs/<timestamp>` of the caller's run (Tirion result files and receipts go below it). */
  runDir: string;
  target: Target;
  env: Record<string, string | undefined>;
  ledger: Ledger;
  events: EventLog;
  /** Runs gh and git. */
  run: Run;
  sonar: SonarLike;
  sonarOrg: string;
  tirion: TirionRunner;
  now: () => number;
  author: Author;
  model: string;
  /** At most this many pull requests are looked at per call, oldest first. */
  maxPrs: number;
  /** Charged when Tirion's result carries no cost. */
  estimatedTirionCostUsd: number;
  sonarDeadlineMs: number;
  /** Key of the entry's pull request analysis in Sonar. Defaults to the issue key, which Vigil's own scans use. */
  sonarPrKey?: (e: LedgerEntry) => string;
  /** Defaults to `createBabysitVerifier(options)`. */
  verify?: BabysitVerifier;
}

type Ctx = BabysitOptions & {
  secrets: string[];
  verify: BabysitVerifier;
  repo: string;
  summary: BabysitSummary;
};

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/g, '_');
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function stamp(c: Ctx): string {
  return new Date(c.now()).toISOString();
}

/** Untrusted text from gh or Sonar: redacted, stripped of control characters, one line, capped. */
function clean(c: Ctx, text: string, max = NAME_MAX_CHARS): string {
  return sanitizeText(redactString(text, c.secrets), false).slice(0, max);
}

function describe(c: Ctx, err: unknown): string {
  const e = err as Error;
  return clean(c, `${e.name}: ${e.message}`, 300);
}

/** Where the repair of one pull request is worked on. */
export function repairWorktreePath(cwd: string, target: string, issueKey: string): string {
  return join(cwd, '.work', target, '_babysit', safeName(issueKey));
}

function repairBranch(issueKey: string): string {
  return `vigil-babysit/${safeName(issueKey)}`;
}

function prKeyOf(o: Pick<BabysitOptions, 'sonarPrKey'>, e: LedgerEntry): string {
  return o.sonarPrKey ? o.sonarPrKey(e) : e.issueKey;
}

async function exec(c: Ctx, cwd: string, command: string[], okCodes: readonly number[] = [0]): Promise<string> {
  const r = await c.run({ command, cwd, env: { ...c.env, GIT_TERMINAL_PROMPT: '0' }, timeoutMs: NETWORK_TIMEOUT_MS });
  if (r.exitCode === null || !okCodes.includes(r.exitCode)) {
    const detail = r.stderr.trim().split('\n').slice(-2).join(' | ');
    throw new Error(`${command.slice(0, 3).join(' ')} failed (exit ${r.exitCode}): ${clean(c, detail, 300)}`);
  }
  return r.stdout;
}

// ---------------------------------------------------------------------------------------------
// Observe
// ---------------------------------------------------------------------------------------------

interface CheckSignal {
  name: string;
  pending: boolean;
  failed: boolean;
  runId: string | null;
}

interface PrView {
  state: string;
  head: string;
  mergeable: string;
  checks: CheckSignal[];
}

function parseCheck(raw: Record<string, unknown>): CheckSignal {
  const name = str(raw.name) || str(raw.context) || 'unnamed check';
  const url = str(raw.detailsUrl) || str(raw.targetUrl);
  const runId = RUN_ID.exec(url)?.[1] ?? null;
  if (typeof raw.status === 'string') {
    // A check run: still running or queued until it is COMPLETED.
    const done = raw.status.toUpperCase() === 'COMPLETED';
    return { name, pending: !done, failed: done && FAILED_CONCLUSIONS.has(str(raw.conclusion).toUpperCase()), runId };
  }
  // A commit status.
  const state = str(raw.state).toUpperCase();
  return { name, pending: PENDING_STATES.has(state), failed: FAILED_STATES.has(state), runId };
}

function parsePrView(stdout: string): PrView {
  const j: unknown = JSON.parse(stdout);
  if (!isObj(j)) throw new Error('gh pr view returned no object');
  const head = str(j.headRefOid).toLowerCase();
  if (!HEX_SHA.test(head)) throw new Error('gh pr view returned no valid headRefOid');
  const rollup = Array.isArray(j.statusCheckRollup) ? j.statusCheckRollup : [];
  return {
    state: str(j.state).toUpperCase(),
    head,
    mergeable: str(j.mergeable).toUpperCase().replace(/[^A-Z_]/g, ''),
    checks: rollup.filter(isObj).map(parseCheck),
  };
}

async function readPr(c: Ctx, e: LedgerEntry): Promise<PrView> {
  const url = e.pr?.url ?? '';
  if (!PR_URL.test(url)) throw new Error('ledger entry has no usable pull request URL');
  const out = await exec(c, c.cwd, ['gh', 'pr', 'view', url, '--json', 'state,headRefOid,mergeable,statusCheckRollup']);
  return parsePrView(out);
}

interface Observation {
  status: 'green' | 'pending' | 'failing';
  reason?: string;
  /** Names of the failing signals. */
  failing: string[];
  sonarMessages: string[];
  waivedGateConditions: string[];
}

/** Failure output of the failing GitHub Actions runs, newest lines first kept, at most REPAIR_OUTPUT_MAX_CHARS in total. */
async function failureOutput(c: Ctx, failed: readonly CheckSignal[]): Promise<string> {
  const runIds = [...new Set(failed.map((f) => f.runId).filter((id): id is string => id !== null))].slice(0, MAX_LOG_RUNS);
  const parts: string[] = [];
  let left = REPAIR_OUTPUT_MAX_CHARS;
  for (const id of runIds) {
    if (left <= 0) break;
    const r = await c.run({ command: ['gh', 'run', 'view', id, '--log-failed'], cwd: c.cwd, env: c.env, timeoutMs: NETWORK_TIMEOUT_MS });
    if (r.exitCode !== 0 || r.stdout.trim() === '') continue;
    const header = `[run ${id}]\n`;
    const body = sanitizeText(redactString(r.stdout, c.secrets), true).trim().slice(-Math.max(0, left - header.length));
    if (body === '') continue;
    parts.push(`${header}${body}`);
    left -= header.length + body.length + 1;
  }
  return parts.join('\n').slice(-REPAIR_OUTPUT_MAX_CHARS);
}

async function observeSonar(c: Ctx, e: LedgerEntry, head: string): Promise<Observation> {
  const project = c.target.sonarProjectKey;
  const key = prKeyOf(c, e);
  const none = { failing: [], sonarMessages: [], waivedGateConditions: [] };
  if ((await c.sonar.getAnalysisRevision(project, '', key)) !== head) return { status: 'pending', reason: 'sonar_analysis_pending', ...none };
  const gate = await c.sonar.getQualityGate(project, key);
  const effective = effectiveGateStatus(gate);
  const newViolations = await c.sonar.getNewViolations(project, key);
  if (newViolations === null) return { status: 'pending', reason: 'sonar_measures_unavailable', ...none };
  const waived = effective === 'OK' && gate.status !== 'OK' ? gate.failedConditions : [];
  const failing: string[] = [];
  if (effective !== 'OK') failing.push('Sonar quality gate');
  if (newViolations > 0) failing.push('Sonar new issues');
  if (failing.length === 0) return { status: 'green', failing, sonarMessages: [], waivedGateConditions: waived };
  const issues = await c.sonar.searchIssues(project, key);
  const sonarMessages = issues.slice(0, MAX_SONAR_MESSAGES).map((i) => clean(c, `${i.rule} ${i.file}${i.line === null ? '' : `:${i.line}`}: ${i.message}`, 300));
  if (effective !== 'OK' && gate.failedConditions.length > 0) {
    sonarMessages.push(clean(c, `Failed quality gate conditions: ${gate.failedConditions.join(', ')}`, 300));
  }
  return { status: 'failing', failing, sonarMessages, waivedGateConditions: waived };
}

/** CI first (anything running means wait), then the Sonar analysis of exactly this head sha. */
async function observe(c: Ctx, e: LedgerEntry, pr: PrView): Promise<{ obs: Observation; failedChecks: CheckSignal[] }> {
  const failedChecks = pr.checks.filter((k) => k.failed);
  if (pr.checks.some((k) => k.pending)) {
    return { obs: { status: 'pending', reason: 'checks_pending', failing: [], sonarMessages: [], waivedGateConditions: [] }, failedChecks };
  }
  const sonar = await observeSonar(c, e, pr.head);
  if (sonar.status === 'pending') return { obs: sonar, failedChecks };
  const failing = [...failedChecks.map((k) => clean(c, k.name)), ...sonar.failing];
  return { obs: { ...sonar, status: failing.length > 0 ? 'failing' : 'green', failing }, failedChecks };
}

// ---------------------------------------------------------------------------------------------
// Verify (the default verifier)
// ---------------------------------------------------------------------------------------------

type VerifierDeps = Pick<BabysitOptions, 'cwd' | 'target' | 'env' | 'run' | 'sonar' | 'sonarOrg' | 'now' | 'sonarDeadlineMs' | 'sonarPrKey'>;

async function addDetached(d: VerifierDeps, repo: string, dir: string, sha: string): Promise<void> {
  rmSync(dir, { recursive: true, force: true });
  await worktreePrune(repo, d.run);
  mkdirSync(dirname(dir), { recursive: true });
  const r = await d.run({ command: ['git', 'worktree', 'add', '--detach', '--force', dir, sha], cwd: repo, timeoutMs: 300_000 });
  if (r.exitCode !== 0) throw new Error(`git worktree add failed (exit ${r.exitCode})`);
}

async function dropDetached(d: VerifierDeps, repo: string, dir: string): Promise<void> {
  rmSync(dir, { recursive: true, force: true });
  await worktreePrune(repo, d.run);
}

/**
 * Scan the repair commit as a pull request analysis, as the pipeline's verify step does, and gather
 * what the verifier's sonar check needs. The gate goes through `effectiveGateStatus` (coverage waiver).
 */
async function collectEvidence(d: VerifierDeps, e: LedgerEntry, patchSha: string, patchDir: string, env: Record<string, string | undefined>): Promise<SonarEvidence> {
  const project = d.target.sonarProjectKey;
  const key = prKeyOf(d, e);
  const args = buildScannerArgs({
    projectKey: project,
    organization: d.sonarOrg,
    patchSha,
    baseBranch: d.target.baseBranch,
    pullRequestKey: key,
    pullRequestBranch: e.branch,
  });
  const scan = await d.run({ command: ['sonar-scanner', ...args], cwd: patchDir, env, timeoutMs: SCANNER_TIMEOUT_MS });
  if (scan.exitCode !== 0) throw new Error(`sonar-scanner exited with ${scan.exitCode}`);
  const task = parseReportTask(readFileSync(join(patchDir, '.scannerwork', 'report-task.txt'), 'utf8'));
  if (!task.ceTaskId) throw new Error('scanner report has no ceTaskId');
  const ce = await d.sonar.waitForTask(task.ceTaskId, { deadlineMs: d.sonarDeadlineMs });
  const gate = await d.sonar.getQualityGate(project, key);
  const effective = effectiveGateStatus(gate);
  return {
    analysisRevision: ce.analysisId ? await d.sonar.getAnalysisRevision(project, ce.analysisId, key) : null,
    qualityGate: effective,
    waivedGateConditions: effective === 'OK' && gate.status !== 'OK' ? gate.failedConditions : [],
    issues: await d.sonar.searchIssues(project, key),
    newViolations: await d.sonar.getNewViolations(project, key),
  };
}

/**
 * The pipeline's verifier, pointed at a repair commit: the regression test still fails on base (the
 * test commit) and passes on the patch, the suite has no new failures against the baseline, the diff
 * stays in scope and a fresh Sonar pull request analysis of the new sha shows the issue resolved and
 * the gate OK. A Sonar authentication failure is rethrown after the receipt, as the pipeline does.
 */
export function createBabysitVerifier(d: VerifierDeps): BabysitVerifier {
  return async ({ entry: e, patchSha }) => {
    const repo = join(d.cwd, '.work', d.target.name, '_repo');
    const root = join(d.cwd, '.work', d.target.name, '_verify', `${safeName(e.issueKey)}-babysit`);
    const base = join(root, 'base');
    const patch = join(root, 'patch');
    const testSha = e.testSha as string;
    const childEnv = buildChildEnv(d.env, join(d.cwd, '.work', 'tmp'));
    mkdirSync(join(d.cwd, '.work', 'tmp'), { recursive: true });
    let authFailure: SonarAuthError | null = null;
    try {
      await addDetached(d, repo, base, testSha);
      await addDetached(d, repo, patch, patchSha);
      const diff = await d.run({ command: ['git', 'diff', '--no-color', testSha, patchSha], cwd: repo, env: childEnv, timeoutMs: 300_000 });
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
        sourceDiff: diff.stdout,
        runCommand: (cwd, command, timeoutSec) => d.run({ command, cwd, env: childEnv, timeoutMs: timeoutSec * 1000 }),
        diffEntries: (from, to) => diffNameStatus(repo, from, to, d.run),
        sonarEvidence: async () => {
          try {
            return await collectEvidence(d, e, patchSha, patch, childEnv);
          } catch (err) {
            if (err instanceof SonarAuthError) authFailure = err;
            throw err;
          }
        },
        now: d.now,
      };
      const receipt = await runVerification(ctx);
      if (authFailure) throw authFailure;
      return receipt;
    } finally {
      await dropDetached(d, repo, base);
      await dropDetached(d, repo, patch);
    }
  };
}

// ---------------------------------------------------------------------------------------------
// Repair
// ---------------------------------------------------------------------------------------------

type Attempt = { kind: 'pushed'; sha: string } | { kind: 'gave_up'; reason: string; detail?: Record<string, unknown> };

const gaveUp = (reason: string, detail?: Record<string, unknown>): Attempt => ({ kind: 'gave_up', reason, ...(detail ? { detail } : {}) });

function record(c: Ctx, e: LedgerEntry, status: BabysitRecord['status'], sha: string, o: { rounds?: number; reason?: string } = {}): void {
  const babysit: BabysitRecord = {
    rounds: o.rounds ?? e.babysit?.rounds ?? 0,
    lastObservedSha: sha,
    status,
    ...(o.reason ? { reason: o.reason } : {}),
    updatedAt: stamp(c),
  };
  c.ledger.update(e.issueKey, { babysit });
}

function tally(c: Ctx, kind: 'green' | 'pending' | 'repaired' | 'gaveUp'): void {
  c.summary.observed += 1;
  c.summary[kind] += 1;
}

function sameDir(a: string, b: string): boolean {
  const real = (p: string): string => (existsSync(p) ? realpathSync(p) : resolve(p));
  return real(a) === real(b);
}

async function removeWorktree(c: Ctx, wt: string): Promise<void> {
  rmSync(wt, { recursive: true, force: true });
  await worktreePrune(c.repo, c.run);
}

/** The files the original fix touched plus the regression test; paths with glob characters are left out (narrower, never wider). */
async function allowedFiles(c: Ctx, e: LedgerEntry): Promise<string[]> {
  const touched = await diffNames(c.repo, e.baseSha as string, e.patchSha as string, c.run);
  const files = new Set([...touched, e.testFile as string]);
  return [...files].filter((f) => f !== '' && !/[*?]/.test(f)).sort(compareStrings);
}

/** Reuse a registered repair worktree (a crashed earlier call left it); otherwise create one on the PR head. */
async function prepareWorktree(c: Ctx, e: LedgerEntry, wt: string, head: string): Promise<void> {
  const registered = existsSync(wt) && (await worktreeList(c.repo, c.run)).some((w) => sameDir(w.path, wt));
  if (registered) return;
  rmSync(wt, { recursive: true, force: true });
  await worktreePrune(c.repo, c.run);
  mkdirSync(dirname(wt), { recursive: true });
  await exec(c, c.repo, ['git', 'fetch', '--quiet', 'origin', `refs/heads/${e.branch}`]);
  await revParse(c.repo, head, c.run); // throws when the head commit did not arrive
  await worktreeAdd(c.repo, wt, repairBranch(e.issueKey), head, c.run);
}

/**
 * Bring a reused worktree to a known state. A repair commit made before a crash is adopted (it is
 * verified again anyway) and its sha returned; anything else is reset to the PR head.
 */
async function settleWorktree(c: Ctx, wt: string, head: string): Promise<string | null> {
  const tip = await revParse(wt, 'HEAD', c.run);
  if (tip !== head) {
    const ahead = await c.run({ command: ['git', 'merge-base', '--is-ancestor', head, tip], cwd: wt, timeoutMs: NETWORK_TIMEOUT_MS });
    if (ahead.exitCode === 0) {
      await resetAndClean(wt, tip, c.run);
      return tip;
    }
  }
  await resetAndClean(wt, head, c.run);
  return null;
}

interface RepairInput {
  obs: Observation;
  failureOutput: string;
  round: number;
}

/** One headless Tirion run in the repair worktree; its spend goes to the ledger and the summary. */
async function runRepairTirion(c: Ctx, e: LedgerEntry, wt: string, allowed: string[], i: RepairInput) {
  const root = join(c.cwd, '.work');
  const testFile = e.testFile as string;
  const instructionsFile = writeInstructions(root, c.target.name, {
    mode: 'repair',
    finding: { issueKey: e.issueKey, rule: e.rule, file: e.file, line: e.line, message: e.message },
    testCommand: expandCommand(c.target.singleTestCommand, { testFile }).join(' '),
    allowedGlobs: allowed,
    readOnlyGlobs: [...c.target.sourceGlobs, ...c.target.testGlobs],
    failingChecks: i.obs.failing,
    failureOutput: i.failureOutput,
    sonarMessages: i.obs.sonarMessages,
  });
  const promptFile = join(root, 'instructions', `${safeName(c.target.name)}-${safeName(e.issueKey)}-repair-prompt.md`);
  writeFileSync(promptFile, `Repair the failing check on the open pull request for ${clean(c, e.rule)} at ${clean(c, e.file)}. Follow the instructions file.\n`);
  const resultFile = join(c.runDir, 'tirion', `${safeName(e.issueKey)}-repair-${i.round}.json`);
  mkdirSync(dirname(resultFile), { recursive: true });
  const tmp = join(root, 'tmp');
  mkdirSync(tmp, { recursive: true });
  const outcome = await c.tirion({
    promptFile,
    cwd: wt,
    resultFile,
    timeoutSec: c.target.limits.tirionTimeoutSec,
    model: c.model,
    instructionsFile,
    env: buildChildEnv(c.env, tmp),
  });
  const cost = outcome.result?.costUsd ?? c.estimatedTirionCostUsd;
  c.ledger.addSpend(cost);
  c.summary.spentUsd = Math.round((c.summary.spentUsd + cost) * 1e6) / 1e6;
  const before = c.ledger.require(e.issueKey).tirion;
  c.ledger.update(e.issueKey, {
    tirion: { sessionId: before?.sessionId ?? null, rounds: before?.rounds ?? 0, costUsd: (before?.costUsd ?? 0) + cost },
  });
  return outcome;
}

/** Plain push of the repair commit to the PR branch. Never forced; refused unless the remote branch is an ancestor of it. */
async function pushFastForward(c: Ctx, e: LedgerEntry, wt: string, sha: string): Promise<Attempt> {
  const remote = (await exec(c, wt, ['git', 'ls-remote', 'origin', `refs/heads/${e.branch}`])).trim().split(/\s+/)[0];
  if (remote === sha) return { kind: 'pushed', sha }; // a crash after the push left it there
  if (!remote) return gaveUp('remote_branch_missing');
  if (!HEX_SHA.test(remote)) throw new Error('git ls-remote returned an unexpected value');
  const ff = await c.run({ command: ['git', 'merge-base', '--is-ancestor', remote, sha], cwd: wt, timeoutMs: NETWORK_TIMEOUT_MS });
  if (ff.exitCode !== 0) return gaveUp('non_fast_forward');
  await exec(c, wt, ['git', 'push', 'origin', `${repairBranch(e.issueKey)}:refs/heads/${e.branch}`]);
  return { kind: 'pushed', sha };
}

function writeReceipt(c: Ctx, e: LedgerEntry, round: number, receipt: Receipt): void {
  const file = join(c.runDir, 'receipts', `${safeName(e.issueKey)}-babysit-${round}.json`);
  atomicWriteJson(file, redactValue(receipt, c.secrets));
}

/** Tirion, path guard, commit, deterministic verification, then the push; the first thing that fails ends it with a reason. */
async function attemptRepair(c: Ctx, e: LedgerEntry, head: string, i: RepairInput): Promise<Attempt> {
  if (!BRANCH.test(e.branch) || e.branch.includes('..')) throw new Error('ledger entry has an unusable branch name');
  const wt = repairWorktreePath(c.cwd, c.target.name, e.issueKey);
  await prepareWorktree(c, e, wt, head);
  let sha = await settleWorktree(c, wt, head);
  if (sha === null) {
    const allowed = await allowedFiles(c, e);
    const outcome = await runRepairTirion(c, e, wt, allowed, i);
    if (outcome.proc.timedOut) return gaveUp('tirion_timeout');
    const guard = await guardPaths({ cwd: wt, allowedGlobs: allowed, run: c.run });
    if (guard.violations.length > 0) return gaveUp('guard_violation', { paths: guard.violations.map((p) => clean(c, p, 300)) });
    // Tirion was told to change nothing when it cannot fix the failure safely.
    if (guard.changed.length === 0) return gaveUp('tirion_cannot_fix');
    const message = `fix: address ${i.obs.failing[0] ?? 'failing check'} (babysit round ${i.round})`;
    sha = await commitAs(wt, message, c.author, c.run, [], c.target.contribution.commitTrailers);
  }
  const receipt = await c.verify({ entry: e, patchSha: sha });
  writeReceipt(c, e, i.round, receipt);
  if (receipt.verdict !== 'pass') return gaveUp(withheldReason(receipt));
  return pushFastForward(c, e, wt, sha);
}

async function giveUp(c: Ctx, e: LedgerEntry, sha: string, reason: string, detail: Record<string, unknown> = {}): Promise<void> {
  record(c, e, 'gave_up', sha, { reason });
  c.events.append('babysit.gave_up', { issueKey: e.issueKey, round: e.babysit?.rounds ?? 0, head: sha, reason, ...detail });
  tally(c, 'gaveUp');
  await removeWorktree(c, repairWorktreePath(c.cwd, c.target.name, e.issueKey));
}

async function repair(c: Ctx, e: LedgerEntry, pr: PrView, obs: Observation, failedChecks: CheckSignal[]): Promise<void> {
  const b = e.babysit;
  const resume = b?.reason === REPAIRING && b.lastObservedSha === pr.head;
  const used = b?.rounds ?? 0;
  if (!resume && used >= MAX_REPAIR_ROUNDS) return giveUp(c, e, pr.head, 'max_rounds_reached');
  if (c.ledger.capsReached() === 'budget') {
    record(c, e, 'pending', pr.head, { reason: 'budget' });
    tally(c, 'pending');
    return;
  }
  const round = resume ? used : used + 1;
  // Counted before Tirion runs: a crash must not buy a pull request a third round.
  record(c, e, 'pending', pr.head, { rounds: round, reason: REPAIRING });
  c.events.append('babysit.repair_started', { issueKey: e.issueKey, round, head: pr.head, failing: obs.failing, resumed: resume });
  const input: RepairInput = { obs, round, failureOutput: await failureOutput(c, failedChecks) };
  const attempt = await attemptRepair(c, e, pr.head, input);
  if (attempt.kind === 'gave_up') return giveUp(c, e, pr.head, attempt.reason, attempt.detail);
  record(c, e, 'repaired', attempt.sha, { rounds: round });
  c.events.append('babysit.repair_pushed', { issueKey: e.issueKey, round, from: pr.head, to: attempt.sha, spentUsd: c.summary.spentUsd });
  tally(c, 'repaired');
  await removeWorktree(c, repairWorktreePath(c.cwd, c.target.name, e.issueKey));
}

/** A crash after the push but before the ledger write: the PR head is the commit the repair worktree holds. */
async function recoverPushed(c: Ctx, e: LedgerEntry, pr: PrView): Promise<boolean> {
  const b = e.babysit;
  if (b?.reason !== REPAIRING || b.lastObservedSha === pr.head) return false;
  const wt = repairWorktreePath(c.cwd, c.target.name, e.issueKey);
  if (!existsSync(wt) || (await revParse(wt, 'HEAD', c.run)) !== pr.head) return false;
  record(c, e, 'repaired', pr.head, { rounds: b.rounds });
  c.events.append('babysit.repair_pushed', { issueKey: e.issueKey, round: b.rounds, from: b.lastObservedSha, to: pr.head, recovered: true });
  tally(c, 'repaired');
  await removeWorktree(c, wt);
  return true;
}

// ---------------------------------------------------------------------------------------------
// The babysitter
// ---------------------------------------------------------------------------------------------

/** Open pull requests of the target, oldest first; a PR the babysitter gave up on is not looked at again. */
function candidates(c: Ctx): LedgerEntry[] {
  const openedAt = (e: LedgerEntry): string => e.history.findLast((h) => h.state === 'pr_opened')?.at ?? '';
  return c.ledger
    .entries()
    .filter((e) => e.target === c.target.name && e.state === 'pr_opened' && e.pr !== undefined && e.babysit?.status !== 'gave_up')
    .sort((a, b) => compareStrings(openedAt(a), openedAt(b)) || compareStrings(a.issueKey, b.issueKey));
}

/** Returns false when the pull request was not open and so did not use one of the call's slots. */
async function processEntry(c: Ctx, e: LedgerEntry): Promise<boolean> {
  const pr = await readPr(c, e);
  if (pr.state !== 'OPEN') {
    c.events.append('babysit.observed', { issueKey: e.issueKey, prState: clean(c, pr.state), ignored: true });
    return false;
  }
  if (await recoverPushed(c, e, pr)) return true;
  const { obs, failedChecks } = await observe(c, e, pr);
  c.events.append('babysit.observed', {
    issueKey: e.issueKey,
    pr: e.pr?.number,
    head: pr.head,
    mergeable: pr.mergeable,
    status: obs.status,
    ...(obs.reason ? { reason: obs.reason } : {}),
    failing: obs.failing,
    waivedGateConditions: obs.waivedGateConditions,
  });
  if (obs.status === 'failing') {
    await repair(c, e, pr, obs, failedChecks);
    return true;
  }
  record(c, e, obs.status, pr.head, { reason: obs.reason });
  tally(c, obs.status);
  return true;
}

/**
 * Follow the pull requests Vigil opened (ledger state `pr_opened`, oldest first, at most `maxPrs`).
 * A failing check or Sonar gate gets up to two Tirion repair rounds across nights, each re-verified
 * deterministically before a plain, fast-forward push; anything else is left alone. Never merges,
 * closes or force-pushes. Progress lives in the entry's optional `babysit` field.
 */
export async function babysit(o: BabysitOptions): Promise<BabysitSummary> {
  const summary: BabysitSummary = { observed: 0, green: 0, pending: 0, repaired: 0, gaveUp: 0, spentUsd: 0 };
  const c: Ctx = {
    ...o,
    secrets: collectSecrets(o.env),
    summary,
    repo: join(o.cwd, '.work', o.target.name, '_repo'),
    verify: o.verify ?? createBabysitVerifier(o),
  };
  let slots = 0;
  for (const e of candidates(c)) {
    if (slots >= o.maxPrs) break;
    try {
      if (await processEntry(c, e)) slots += 1;
    } catch (err) {
      c.events.append('babysit.error', { issueKey: e.issueKey, error: describe(c, err) });
      // Rejected credentials end the call; any other error leaves this pull request for the next one.
      if (err instanceof SonarAuthError) throw err;
      slots += 1;
    }
  }
  return summary;
}
