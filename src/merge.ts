import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Target } from './config.ts';
import { collectSecrets, redactString } from './events.ts';
import type { EventLog } from './events.ts';
import type { Ledger, LedgerEntry } from './ledger.ts';
import { forkRepoFromUrl } from './pr.ts';
import type { Run } from './procs.ts';
import { SonarAuthError } from './sonar.ts';
import { effectiveGateStatus } from './steps.ts';
import type { SonarLike } from './steps.ts';
import { sanitizeText } from './tirion.ts';
import type { Receipt } from './verifier.ts';

const NETWORK_TIMEOUT_MS = 120_000;
const TEXT_MAX_CHARS = 300;
const SHORT_MAX_CHARS = 120;
const MAX_DETAIL_ITEMS = 20;
const PR_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/\d+$/;
const HEX_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** Conclusions (check runs) and states (commit statuses) that count as a finished, successful check. */
const SUCCESS_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const PENDING_STATES = new Set(['PENDING', 'EXPECTED']);

/** Why a pull request was not merged. The first failing condition wins; the codes are stable (they key the summary). */
export const REFUSAL_REASONS = [
  'auto_merge_disabled',
  'already_merged',
  'no_pull_request',
  'not_fork_repo',
  'no_passing_receipt',
  'head_moved',
  'pr_not_open',
  'not_mergeable',
  'checks_pending',
  'checks_failed',
  'sonar_revision_mismatch',
  'sonar_gate_failed',
  'sonar_measures_unavailable',
  'sonar_new_issues',
] as const;
export type RefusalReason = (typeof REFUSAL_REASONS)[number];

export interface MergeSummary {
  /** Pull request entries looked at in this call. */
  checked: number;
  /** Merged by this call, or found already merged and recorded. */
  merged: number;
  refused: Record<string, number>;
}

export interface MergeOptions {
  /** Repository root; the default receipt lookup resolves `receiptPath` against it. */
  cwd: string;
  /** `runs/<timestamp>` of the caller's run; the default receipt lookup also reads every sibling run's `receipts/`. */
  runDir: string;
  target: Target;
  env: Record<string, string | undefined>;
  ledger: Pick<Ledger, 'entries' | 'update'>;
  events: EventLog;
  /** Runs gh. */
  run: Run;
  sonar: Pick<SonarLike, 'getAnalysisRevision' | 'getQualityGate' | 'getNewViolations'>;
  now: () => number;
  /** `owner/name` of the fork; derived from `target.cloneUrl` when absent. */
  fork?: string;
  /** Key of the entry's pull request analysis in Sonar. Defaults to the issue key, as in `babysit.ts`. */
  sonarPrKey?: (e: LedgerEntry) => string;
  /** Receipts that may vouch for the entry. Defaults to `findReceipts(cwd, runDir)`. */
  receipts?: (e: LedgerEntry) => Receipt[];
}

type Ctx = Omit<MergeOptions, 'receipts'> & {
  secrets: string[];
  fork: string | null;
  receipts: (e: LedgerEntry) => Receipt[];
  summary: MergeSummary;
};

// ---------------------------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------------------------

function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/g, '_');
}

function readReceiptFile(file: string): Receipt | null {
  try {
    const r: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return isObj(r) && r.schema === 'vigil.receipt/1' ? (r as unknown as Receipt) : null;
  } catch {
    return null; // an unreadable receipt vouches for nothing
  }
}

function insideDir(dir: string, file: string): boolean {
  const rel = relative(resolve(dir), resolve(file));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * The receipts on disk that may vouch for an entry: the one its ledger `receiptPath` names, then the
 * pipeline's and the babysitter's receipts (`<key>.json`, `<key>-babysit-<round>.json`) of this run and
 * every earlier run beside it. A pull request the babysitter repaired is vouched for by a babysit receipt.
 */
export function findReceipts(cwd: string, runDir: string, e: LedgerEntry): Receipt[] {
  const name = safeName(e.issueKey);
  const files: string[] = [];
  if (e.receiptPath && insideDir(cwd, join(cwd, e.receiptPath))) files.push(join(cwd, e.receiptPath));
  const runsRoot = dirname(resolve(runDir));
  const runs = existsSync(runsRoot) ? readdirSync(runsRoot).sort() : [];
  const babysit = new RegExp(`^${name.replace(/[.]/g, '\\.')}-babysit-\\d+\\.json$`);
  for (const run of [...runs.map((r) => join(runsRoot, r)), resolve(runDir)]) {
    const dir = join(run, 'receipts');
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).sort()) {
      if (f === `${name}.json` || babysit.test(f)) files.push(join(dir, f));
    }
  }
  return [...new Set(files)].map(readReceiptFile).filter((r): r is Receipt => r !== null);
}

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** Untrusted text from gh, Sonar or a receipt: redacted, stripped of control characters, one line, capped. */
function clean(c: Ctx, text: string, max = SHORT_MAX_CHARS): string {
  return sanitizeText(redactString(text, c.secrets), false).slice(0, max);
}

function describe(c: Ctx, err: unknown): string {
  const e = err as Error;
  return clean(c, `${e.name}: ${e.message}`, TEXT_MAX_CHARS);
}

async function exec(c: Ctx, command: string[]): Promise<string> {
  const r = await c.run({ command, cwd: c.cwd, env: { ...c.env, GIT_TERMINAL_PROMPT: '0' }, timeoutMs: NETWORK_TIMEOUT_MS });
  if (r.exitCode !== 0) {
    const detail = r.stderr.trim().split('\n').slice(-2).join(' | ');
    throw new Error(`${command.slice(0, 3).join(' ')} failed (exit ${r.exitCode}): ${clean(c, detail, TEXT_MAX_CHARS)}`);
  }
  return r.stdout;
}

// ---------------------------------------------------------------------------------------------
// Observe the pull request
// ---------------------------------------------------------------------------------------------

type CheckVerdict = 'ok' | 'pending' | 'failed';

interface PrView {
  state: string;
  head: string;
  mergeable: string;
  checks: { name: string; verdict: CheckVerdict }[];
  mergeSha: string;
  mergedAt: string;
}

/** A check run is done at COMPLETED; a commit status carries a `state`. Anything unrecognised is not green. */
function checkVerdict(raw: Record<string, unknown>): CheckVerdict {
  if (typeof raw.status === 'string') {
    if (raw.status.toUpperCase() !== 'COMPLETED') return 'pending';
    return SUCCESS_CONCLUSIONS.has(str(raw.conclusion).toUpperCase()) ? 'ok' : 'failed';
  }
  const state = str(raw.state).toUpperCase();
  if (PENDING_STATES.has(state)) return 'pending';
  return state === 'SUCCESS' ? 'ok' : 'failed';
}

function parsePrView(stdout: string): PrView {
  const j: unknown = JSON.parse(stdout);
  if (!isObj(j)) throw new Error('gh pr view returned no object');
  const head = str(j.headRefOid).toLowerCase();
  if (!HEX_SHA.test(head)) throw new Error('gh pr view returned no valid headRefOid');
  const rollup = Array.isArray(j.statusCheckRollup) ? j.statusCheckRollup : [];
  const mergeSha = isObj(j.mergeCommit) ? str(j.mergeCommit.oid).toLowerCase() : '';
  return {
    state: str(j.state).toUpperCase().replace(/[^A-Z_]/g, ''),
    head,
    mergeable: str(j.mergeable).toUpperCase().replace(/[^A-Z_]/g, ''),
    checks: rollup.filter(isObj).map((k) => ({ name: str(k.name) || str(k.context) || 'unnamed check', verdict: checkVerdict(k) })),
    mergeSha: HEX_SHA.test(mergeSha) ? mergeSha : '',
    mergedAt: str(j.mergedAt),
  };
}

async function readPr(c: Ctx, url: string): Promise<PrView> {
  return parsePrView(await exec(c, ['gh', 'pr', 'view', url, '--json', 'state,headRefOid,mergeable,statusCheckRollup,mergeCommit,mergedAt']));
}

// ---------------------------------------------------------------------------------------------
// Decide
// ---------------------------------------------------------------------------------------------

interface Refusal {
  reason: RefusalReason;
  detail?: Record<string, unknown>;
}

const refuse = (reason: RefusalReason, detail?: Record<string, unknown>): Refusal => ({ reason, ...(detail ? { detail } : {}) });

function stamp(c: Ctx): string {
  return new Date(c.now()).toISOString();
}

/** A passing receipt of this entry, for any patch; `head_moved` tells the stale ones apart from none at all. */
function passingReceipts(c: Ctx, e: LedgerEntry): Receipt[] {
  return c
    .receipts(e)
    .filter((r) => r.schema === 'vigil.receipt/1' && r.issueKey === e.issueKey && r.verdict === 'pass' && typeof r.patchSha === 'string');
}

async function sonarRefusal(c: Ctx, e: LedgerEntry, head: string): Promise<Refusal | null> {
  const project = c.target.sonarProjectKey;
  const key = c.sonarPrKey ? c.sonarPrKey(e) : e.issueKey;
  const revision = await c.sonar.getAnalysisRevision(project, '', key);
  if (revision?.toLowerCase() !== head) {
    return refuse('sonar_revision_mismatch', { head, revision: revision === null ? null : clean(c, revision) });
  }
  const gate = await c.sonar.getQualityGate(project, key);
  if (effectiveGateStatus(gate) !== 'OK') {
    return refuse('sonar_gate_failed', {
      status: clean(c, gate.status),
      failedConditions: gate.failedConditions.slice(0, MAX_DETAIL_ITEMS).map((x) => clean(c, x)),
    });
  }
  const newViolations = await c.sonar.getNewViolations(project, key);
  if (newViolations === null) return refuse('sonar_measures_unavailable');
  return newViolations > 0 ? refuse('sonar_new_issues', { newViolations }) : null;
}

/** Conditions 2 to 5, in order, against a pull request that is still open. Null means every one holds. */
async function firstFailure(c: Ctx, e: LedgerEntry, pr: PrView): Promise<Refusal | null> {
  const receipts = passingReceipts(c, e);
  if (receipts.length === 0) return refuse('no_passing_receipt');
  if (!receipts.some((r) => r.patchSha.toLowerCase() === pr.head)) {
    return refuse('head_moved', { head: pr.head, verified: receipts.slice(0, MAX_DETAIL_ITEMS).map((r) => clean(c, r.patchSha, 64)) });
  }
  if (pr.state !== 'OPEN') return refuse('pr_not_open', { state: clean(c, pr.state) });
  if (pr.mergeable !== 'MERGEABLE') return refuse('not_mergeable', { mergeable: clean(c, pr.mergeable) });
  const pending = pr.checks.filter((k) => k.verdict === 'pending');
  if (pending.length > 0) return refuse('checks_pending', { checks: pending.slice(0, MAX_DETAIL_ITEMS).map((k) => clean(c, k.name)) });
  const failed = pr.checks.filter((k) => k.verdict === 'failed');
  if (failed.length > 0) return refuse('checks_failed', { checks: failed.slice(0, MAX_DETAIL_ITEMS).map((k) => clean(c, k.name)) });
  return sonarRefusal(c, e, pr.head);
}

// ---------------------------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------------------------

function recordMerge(c: Ctx, e: LedgerEntry, pr: PrView, extra: Record<string, unknown>): void {
  if (pr.mergeSha === '') throw new Error('merged pull request has no merge commit');
  const mergedAt = Number.isNaN(Date.parse(pr.mergedAt)) ? stamp(c) : new Date(pr.mergedAt).toISOString();
  c.ledger.update(e.issueKey, { merge: { sha: pr.mergeSha, mergedAt } });
  c.summary.merged += 1;
  c.events.append('merge.done', { issueKey: e.issueKey, pr: e.pr?.number, sha: pr.mergeSha, mergedAt, ...extra });
}

/** A merge commit (never squash or rebase), only if the head is still the verified one; the branch is kept. */
async function merge(c: Ctx, e: LedgerEntry, url: string, head: string): Promise<void> {
  const out = await exec(c, ['gh', 'pr', 'merge', url, '--merge', '--match-head-commit', head]);
  const after = await readPr(c, url);
  if (after.state !== 'MERGED') throw new Error('gh pr merge succeeded but the pull request is not merged');
  recordMerge(c, e, after, { head, output: clean(c, out, TEXT_MAX_CHARS) });
}

/** Returns a refusal, or null when the entry was merged or found merged. */
async function processEntry(c: Ctx, e: LedgerEntry): Promise<Refusal | null> {
  if (c.target.autoMerge !== true) return refuse('auto_merge_disabled');
  if (e.merge) return refuse('already_merged', { sha: clean(c, e.merge.sha, 64) });
  const url = e.pr?.url ?? '';
  const parts = PR_URL.exec(url);
  if (!parts) return refuse('no_pull_request');
  // The pull request must live in the fork, never upstream.
  if (c.fork === null || `${parts[1]}/${parts[2]}`.toLowerCase() !== c.fork.toLowerCase()) {
    return refuse('not_fork_repo', { repo: clean(c, `${parts[1]}/${parts[2]}`) });
  }
  const pr = await readPr(c, url);
  if (pr.state === 'MERGED') {
    recordMerge(c, e, pr, { head: pr.head, alreadyMerged: true });
    return null;
  }
  const refusal = await firstFailure(c, e, pr);
  if (refusal) return refusal;
  await merge(c, e, url, pr.head);
  return null;
}

/**
 * Opt-in merge-when-green for the pull requests Vigil opened (ledger state `pr_opened`, never changed).
 * An entry is merged only when its target has `autoMerge: true`, a passing receipt vouches for the
 * pull request's current head, the pull request is open in the fork and mergeable, every check finished
 * green, and Sonar analysed exactly that head with the gate OK and no new issues. The first condition that
 * fails is recorded as the refusal. Uses `gh pr merge <url> --merge --match-head-commit <sha>` only; a pull
 * request found merged already is recorded without merging again. The result is on the entry's `merge` field.
 */
export async function mergeWhenGreen(o: MergeOptions): Promise<MergeSummary> {
  const summary: MergeSummary = { checked: 0, merged: 0, refused: {} };
  const c: Ctx = {
    ...o,
    secrets: collectSecrets(o.env),
    fork: o.fork ?? forkRepoFromUrl(o.target.cloneUrl),
    receipts: o.receipts ?? ((e) => findReceipts(o.cwd, o.runDir, e)),
    summary,
  };
  for (const e of c.ledger.entries().filter((x) => x.target === c.target.name && x.state === 'pr_opened')) {
    summary.checked += 1;
    c.events.append('merge.checked', { issueKey: e.issueKey, pr: e.pr?.number });
    try {
      const refusal = await processEntry(c, e);
      if (refusal === null) continue;
      summary.refused[refusal.reason] = (summary.refused[refusal.reason] ?? 0) + 1;
      c.events.append('merge.refused', { issueKey: e.issueKey, pr: e.pr?.number, reason: refusal.reason, ...refusal.detail });
    } catch (err) {
      c.events.append('merge.error', { issueKey: e.issueKey, pr: e.pr?.number, error: describe(c, err) });
      // Rejected credentials end the call; any other error leaves this pull request for the next one.
      if (err instanceof SonarAuthError) throw err;
    }
  }
  return summary;
}
