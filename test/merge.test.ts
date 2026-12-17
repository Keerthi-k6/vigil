import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { validateTarget } from '../src/config.ts';
import type { Target } from '../src/config.ts';
import type { EventLog } from '../src/events.ts';
import { Ledger } from '../src/ledger.ts';
import type { LedgerEntry } from '../src/ledger.ts';
import { REFUSAL_REASONS, findReceipts, mergeWhenGreen } from '../src/merge.ts';
import type { MergeOptions, MergeSummary, RefusalReason } from '../src/merge.ts';
import type { ProcResult, Run } from '../src/procs.ts';
import { SonarAuthError, SonarUnavailableError } from '../src/sonar.ts';
import type { Receipt } from '../src/verifier.ts';

mkdirSync(resolve('.work'), { recursive: true });
const root = mkdtempSync(resolve('.work', 'test-merge-'));
after(() => rmSync(root, { recursive: true, force: true }));

const NOW = 1_766_000_000_000;
const HEAD = 'a'.repeat(40);
const MOVED = 'c'.repeat(40);
const MERGE_SHA = 'b'.repeat(40);
const MERGED_AT = '2025-12-17T19:00:00Z';
const FORK = 'me/demo';
const URL = `https://github.com/${FORK}/pull/7`;
const URL2 = `https://github.com/${FORK}/pull/8`;
const SECRET = 'ghp_supersecrettokenvalue123456';
const OK_RUN: ProcResult = { exitCode: 0, signal: null, timedOut: false, stdout: '', stderr: '', truncated: false };

let counter = 0;
const freshDir = (): string => {
  const d = join(root, `d${counter++}`);
  mkdirSync(d, { recursive: true });
  return d;
};

const targetRaw = {
  name: 'demo',
  cloneUrl: `https://github.com/${FORK}.git`,
  baseBranch: 'main',
  testCommand: ['pytest'],
  singleTestCommand: ['pytest', '{testFile}'],
  baselineFailures: [],
  sonarProjectKey: 'me_demo',
  sourceGlobs: ['src/**/*.py'],
  testGlobs: ['tests/**/*.py'],
};

const targetWith = (extra: Record<string, unknown> = { autoMerge: true }): Target => validateTarget({ ...targetRaw, ...extra });

// ---------------------------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------------------------

interface GhPr {
  state: string;
  headRefOid: string;
  mergeable: string;
  statusCheckRollup: unknown[];
  mergeCommit?: { oid: string } | null;
  mergedAt?: string | null;
}

const checkRun = (name: string, status: string, conclusion: string | null = null): Record<string, unknown> => ({
  __typename: 'CheckRun',
  name,
  status,
  conclusion,
});
const commitStatus = (context: string, state: string): Record<string, unknown> => ({ __typename: 'StatusContext', context, state });

const openPr = (): GhPr => ({
  state: 'OPEN',
  headRefOid: HEAD,
  mergeable: 'MERGEABLE',
  statusCheckRollup: [checkRun('build', 'COMPLETED', 'SUCCESS')],
});

const receipt = (issueKey: string, patchSha = HEAD, verdict: 'pass' | 'fail' = 'pass'): Receipt =>
  ({
    schema: 'vigil.receipt/1',
    issueKey,
    target: 'demo',
    baseSha: 'd'.repeat(40),
    patchSha,
    verdict,
    checks: {},
    oneLineDiff: '',
    failingOutput: '',
    passingOutput: '',
    timings: { totalSec: 1 },
    costUsd: 0,
    createdAt: '2025-12-17T18:00:00.000Z',
  }) as unknown as Receipt;

interface World {
  dir: string;
  ledger: Ledger;
  target: Target;
  prs: Record<string, GhPr>;
  /** Receipts returned for every entry. */
  receipts: Receipt[];
  calls: string[][];
  mergeCalls: string[][];
  viewFail: ProcResult | null;
  mergeFail: ProcResult | null;
  /** Leave the PR open after a successful `gh pr merge` (a merge queue, say). */
  mergeNoEffect: boolean;
  sonar: {
    revision: string | null;
    gate: { status: string; failedConditions: string[] };
    newViolations: number | null;
    error: Error | null;
    keys: string[];
  };
  events: { type: string; [k: string]: unknown }[];
  eventLog: EventLog;
  options: (over?: Partial<MergeOptions>) => MergeOptions;
  run: (over?: Partial<MergeOptions>) => Promise<MergeSummary>;
  entry: (key: string) => LedgerEntry;
  merges: () => string[];
  eventsOf: (type: string) => { type: string; [k: string]: unknown }[];
}

function addPr(ledger: Ledger, key: string, url: string, target = 'demo'): void {
  ledger.addCandidate({
    issueKey: key,
    target,
    rule: 'python:S930',
    file: 'src/a.py',
    line: 3,
    message: 'm',
    severity: 'MAJOR',
    branch: `vigil/${target}/${key}`,
    worktree: `.work/${target}/${key}`,
  });
  for (const s of ['scouted', 'worktree_ready', 'test_written', 'fix_ok', 'verified'] as const) ledger.transition(key, s);
  ledger.recordPr(key, { number: Number(url.split('/').pop()), url });
}

function makeWorld(extraTarget: Record<string, unknown> | null = { autoMerge: true }): World {
  const dir = freshDir();
  const ledger = Ledger.open({ dir, runId: 'run-1', budgetUsd: 10, maxPrs: 5, now: () => NOW });
  addPr(ledger, 'K1', URL);
  const events: World['events'] = [];
  const w: World = {
    dir,
    ledger,
    target: extraTarget === null ? targetWith({}) : targetWith(extraTarget),
    prs: { [URL]: openPr(), [URL2]: openPr() },
    receipts: [receipt('K1'), receipt('K2')],
    calls: [],
    mergeCalls: [],
    viewFail: null,
    mergeFail: null,
    mergeNoEffect: false,
    sonar: { revision: HEAD, gate: { status: 'OK', failedConditions: [] }, newViolations: 0, error: null, keys: [] },
    events,
    eventLog: { file: '', append: (type, data = {}) => void events.push({ ...data, type }) },
    options: () => ({}) as MergeOptions,
    run: async () => ({ checked: 0, merged: 0, refused: {} }),
    entry: (key) => ledger.require(key),
    merges: () => w.mergeCalls.map((c) => c.join(' ')),
    eventsOf: (type) => events.filter((e) => e.type === type),
  };
  const run: Run = async (o) => {
    w.calls.push([...o.command]);
    const [bin, sub, verb, url] = o.command;
    if (bin !== 'gh' || sub !== 'pr') return { ...OK_RUN, exitCode: 1, stderr: 'unexpected call' };
    if (verb === 'view') {
      if (w.viewFail) return w.viewFail;
      const pr = w.prs[url];
      return pr ? { ...OK_RUN, stdout: JSON.stringify(pr) } : { ...OK_RUN, exitCode: 1, stderr: 'no such pull request' };
    }
    if (verb === 'merge') {
      w.mergeCalls.push([...o.command]);
      if (w.mergeFail) return w.mergeFail;
      if (!w.mergeNoEffect) w.prs[url] = { ...w.prs[url], state: 'MERGED', mergeCommit: { oid: MERGE_SHA }, mergedAt: MERGED_AT };
      return { ...OK_RUN, stdout: 'Merged pull request' };
    }
    return { ...OK_RUN, exitCode: 1, stderr: 'unexpected gh call' };
  };
  const guard = (): void => {
    if (w.sonar.error) throw w.sonar.error;
  };
  w.options = (over = {}) => ({
    cwd: dir,
    runDir: join(dir, 'runs', 'now'),
    target: w.target,
    env: { GITHUB_TOKEN: SECRET },
    ledger,
    events: w.eventLog,
    run,
    sonar: {
      getAnalysisRevision: async (_project, _id, key) => {
        w.sonar.keys.push(key);
        guard();
        return w.sonar.revision;
      },
      getQualityGate: async () => {
        guard();
        return w.sonar.gate;
      },
      getNewViolations: async () => {
        guard();
        return w.sonar.newViolations;
      },
    },
    now: () => NOW,
    receipts: () => w.receipts,
    ...over,
  });
  w.run = (over) => mergeWhenGreen(w.options(over));
  return w;
}

function assertRefused(w: World, s: MergeSummary, reason: RefusalReason): void {
  assert.deepEqual(s, { checked: 1, merged: 0, refused: { [reason]: 1 } });
  assert.deepEqual(w.mergeCalls, [], 'gh pr merge must not run');
  assert.equal(w.entry('K1').merge, undefined);
  assert.equal(w.entry('K1').state, 'pr_opened');
  assert.equal(w.eventsOf('merge.refused')[0]?.reason, reason);
  assert.equal(w.eventsOf('merge.checked').length, 1);
  assert.equal(w.eventsOf('merge.done').length, 0);
}

// ---------------------------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------------------------

test('a green, verified pull request is merged with exactly a merge commit pinned to the verified head', async () => {
  const w = makeWorld();
  const s = await w.run();
  assert.deepEqual(s, { checked: 1, merged: 1, refused: {} });
  assert.deepEqual(w.mergeCalls, [['gh', 'pr', 'merge', URL, '--merge', '--match-head-commit', HEAD]]);
  const flags = w.mergeCalls.flat();
  for (const bad of ['--squash', '--rebase', '--admin', '--auto', '--delete-branch', '-d']) assert.ok(!flags.includes(bad), bad);
  assert.deepEqual(w.entry('K1').merge, { sha: MERGE_SHA, mergedAt: new Date(MERGED_AT).toISOString() });
  assert.equal(w.entry('K1').state, 'pr_opened', 'merge is data on the entry, not a state');
  assert.deepEqual(w.events.map((e) => e.type), ['merge.checked', 'merge.done']);
  const done = w.eventsOf('merge.done')[0];
  assert.equal(done.sha, MERGE_SHA);
  assert.equal(done.issueKey, 'K1');
  assert.equal(done.pr, 7);
  assert.equal(done.output, 'Merged pull request');
  w.ledger.release();
});

test('the merge is persisted: a reopened ledger still has it', async () => {
  const w = makeWorld();
  await w.run();
  w.ledger.release();
  const again = Ledger.open({ dir: w.dir, runId: 'run-1', budgetUsd: 10, maxPrs: 5, now: () => NOW });
  assert.deepEqual(again.require('K1').merge, { sha: MERGE_SHA, mergedAt: new Date(MERGED_AT).toISOString() });
  again.release();
});

test('the coverage-only gate waiver counts as green', async () => {
  const w = makeWorld();
  w.sonar.gate = { status: 'ERROR', failedConditions: ['new_coverage', 'new_line_coverage'] };
  const s = await w.run();
  assert.equal(s.merged, 1);
  assert.equal(w.mergeCalls.length, 1);
  w.ledger.release();
});

test('neutral, skipped and successful commit statuses count as succeeded; the Sonar key and fork override are honoured', async () => {
  const w = makeWorld();
  w.prs[URL].statusCheckRollup = [
    checkRun('a', 'COMPLETED', 'NEUTRAL'),
    checkRun('b', 'completed', 'skipped'),
    commitStatus('ci/legacy', 'SUCCESS'),
  ];
  w.receipts = [receipt('K1', HEAD.toUpperCase())];
  w.prs[URL].headRefOid = HEAD.toUpperCase();
  const s = await w.run({ sonarPrKey: (e) => `pr-${e.pr?.number}` });
  assert.equal(s.merged, 1);
  assert.deepEqual(w.sonar.keys, ['pr-7']);
  w.ledger.release();
});

test('a head sha reported in capitals is normalised before it is pinned', async () => {
  const w = makeWorld();
  w.prs[URL].headRefOid = HEAD.toUpperCase();
  await w.run();
  assert.equal(w.mergeCalls[0][6], HEAD);
  w.ledger.release();
});

test('a pull request with no checks at all passes the check condition', async () => {
  const w = makeWorld();
  w.prs[URL].statusCheckRollup = [];
  delete (w.prs[URL] as Partial<GhPr>).statusCheckRollup;
  assert.equal((await w.run()).merged, 1);
  w.ledger.release();
});

// ---------------------------------------------------------------------------------------------
// Opt-in
// ---------------------------------------------------------------------------------------------

test('autoMerge absent means gh is never called at all', async () => {
  const w = makeWorld(null);
  assert.equal(w.target.autoMerge, undefined);
  const s = await w.run();
  assertRefused(w, s, 'auto_merge_disabled');
  assert.deepEqual(w.calls, []);
  w.ledger.release();
});

test('autoMerge false means gh is never called at all', async () => {
  const w = makeWorld({ autoMerge: false });
  const s = await w.run();
  assertRefused(w, s, 'auto_merge_disabled');
  assert.deepEqual(w.calls, []);
  w.ledger.release();
});

test('only a literal true counts: a target object that bypassed validation with a truthy string is refused', async () => {
  const w = makeWorld();
  (w.target as unknown as Record<string, unknown>).autoMerge = 'true';
  assertRefused(w, await w.run(), 'auto_merge_disabled');
  assert.deepEqual(w.calls, []);
  w.ledger.release();
});

// ---------------------------------------------------------------------------------------------
// Every refusal reason, individually
// ---------------------------------------------------------------------------------------------

const scenarios: [string, RefusalReason, (w: World) => void][] = [
  ['no receipt at all', 'no_passing_receipt', (w) => (w.receipts = [])],
  ['a failing receipt', 'no_passing_receipt', (w) => (w.receipts = [receipt('K1', HEAD, 'fail')])],
  ['a receipt of another entry', 'no_passing_receipt', (w) => (w.receipts = [receipt('K2')])],
  ['a receipt with another schema', 'no_passing_receipt', (w) => (w.receipts = [{ ...receipt('K1'), schema: 'other' } as unknown as Receipt])],
  ['the head moved after verification', 'head_moved', (w) => (w.prs[URL].headRefOid = MOVED)],
  ['a passing receipt for an older patch only', 'head_moved', (w) => (w.receipts = [receipt('K1', MOVED)])],
  ['a closed pull request', 'pr_not_open', (w) => (w.prs[URL].state = 'CLOSED')],
  ['merge conflicts', 'not_mergeable', (w) => (w.prs[URL].mergeable = 'CONFLICTING')],
  ['mergeability not computed yet', 'not_mergeable', (w) => (w.prs[URL].mergeable = 'UNKNOWN')],
  ['no mergeable field', 'not_mergeable', (w) => delete (w.prs[URL] as Partial<GhPr>).mergeable],
  ['a check run still running', 'checks_pending', (w) => (w.prs[URL].statusCheckRollup = [checkRun('build', 'IN_PROGRESS')])],
  ['a queued check run', 'checks_pending', (w) => (w.prs[URL].statusCheckRollup = [checkRun('build', 'QUEUED')])],
  ['a pending commit status', 'checks_pending', (w) => (w.prs[URL].statusCheckRollup = [commitStatus('ci', 'PENDING')])],
  ['an expected commit status', 'checks_pending', (w) => (w.prs[URL].statusCheckRollup = [commitStatus('ci', 'EXPECTED')])],
  [
    'one pending check beside a green one',
    'checks_pending',
    (w) => (w.prs[URL].statusCheckRollup = [checkRun('lint', 'COMPLETED', 'SUCCESS'), checkRun('build', 'IN_PROGRESS')]),
  ],
  ['a failed check run', 'checks_failed', (w) => (w.prs[URL].statusCheckRollup = [checkRun('build', 'COMPLETED', 'FAILURE')])],
  ['a stale check run', 'checks_failed', (w) => (w.prs[URL].statusCheckRollup = [checkRun('build', 'COMPLETED', 'STALE')])],
  ['a completed check run without a conclusion', 'checks_failed', (w) => (w.prs[URL].statusCheckRollup = [checkRun('build', 'COMPLETED')])],
  ['an errored commit status', 'checks_failed', (w) => (w.prs[URL].statusCheckRollup = [commitStatus('ci', 'ERROR')])],
  ['a rollup entry of no known shape', 'checks_failed', (w) => (w.prs[URL].statusCheckRollup = [{ name: 'weird' }, 'junk'])],
  ['an analysis of another revision', 'sonar_revision_mismatch', (w) => (w.sonar.revision = MOVED)],
  ['no analysis yet', 'sonar_revision_mismatch', (w) => (w.sonar.revision = null)],
  [
    'a failing quality gate',
    'sonar_gate_failed',
    (w) => (w.sonar.gate = { status: 'ERROR', failedConditions: ['new_reliability_rating'] }),
  ],
  [
    'a coverage waiver does not cover other conditions',
    'sonar_gate_failed',
    (w) => (w.sonar.gate = { status: 'ERROR', failedConditions: ['new_coverage', 'new_security_rating'] }),
  ],
  ['a gate that is not OK without conditions', 'sonar_gate_failed', (w) => (w.sonar.gate = { status: 'NONE', failedConditions: [] })],
  ['no new-issue measure', 'sonar_measures_unavailable', (w) => (w.sonar.newViolations = null)],
  ['new issues', 'sonar_new_issues', (w) => (w.sonar.newViolations = 2)],
];

for (const [name, reason, arrange] of scenarios) {
  test(`refused as ${reason}: ${name}`, async () => {
    const w = makeWorld();
    arrange(w);
    assertRefused(w, await w.run(), reason);
    w.ledger.release();
  });
}

test('every refusal reason has a scenario above or a dedicated test below', () => {
  const covered = new Set<string>(scenarios.map((s) => s[1]));
  const dedicated = ['auto_merge_disabled', 'already_merged', 'no_pull_request', 'not_fork_repo'];
  assert.deepEqual([...REFUSAL_REASONS].filter((r) => !covered.has(r) && !dedicated.includes(r)), []);
});

test('the first failing condition is the one recorded when several fail', async () => {
  const w = makeWorld();
  w.prs[URL].headRefOid = MOVED;
  w.prs[URL].mergeable = 'CONFLICTING';
  w.prs[URL].statusCheckRollup = [checkRun('build', 'COMPLETED', 'FAILURE')];
  w.sonar.newViolations = 3;
  assertRefused(w, await w.run(), 'head_moved');
  w.ledger.release();
});

test('pending checks are reported before failed ones', async () => {
  const w = makeWorld();
  w.prs[URL].statusCheckRollup = [checkRun('a', 'COMPLETED', 'FAILURE'), checkRun('b', 'QUEUED')];
  assertRefused(w, await w.run(), 'checks_pending');
  w.ledger.release();
});

test('refusal details are redacted and capped', async () => {
  const w = makeWorld();
  w.prs[URL].statusCheckRollup = [checkRun(`build ${SECRET}\nnext line`, 'QUEUED')];
  await w.run();
  const refused = w.eventsOf('merge.refused')[0];
  assert.deepEqual(refused.checks, ['build [REDACTED] next line']);
  assert.ok(!JSON.stringify(w.events).includes(SECRET));
  w.ledger.release();
});

test('gate and revision details are kept on the refusal event', async () => {
  const w = makeWorld();
  w.sonar.gate = { status: 'ERROR', failedConditions: ['new_security_rating'] };
  await w.run();
  assert.deepEqual(w.eventsOf('merge.refused')[0].failedConditions, ['new_security_rating']);
  const v = makeWorld();
  v.sonar.revision = MOVED;
  await v.run();
  assert.equal(v.eventsOf('merge.refused')[0].revision, MOVED);
  assert.equal(v.eventsOf('merge.refused')[0].head, HEAD);
  w.ledger.release();
  v.ledger.release();
});

// ---------------------------------------------------------------------------------------------
// Fork only
// ---------------------------------------------------------------------------------------------

test('a pull request in the upstream repository is never merged, and gh is not even asked', async () => {
  const w = makeWorld();
  const up = 'https://github.com/upstream/demo/pull/9';
  addPr(w.ledger, 'K0', up);
  w.prs[up] = openPr();
  const s = await w.run();
  assert.deepEqual(s, { checked: 2, merged: 1, refused: { not_fork_repo: 1 } });
  assert.ok(!w.calls.some((c) => c.includes(up)));
  assert.equal(w.entry('K0').merge, undefined);
  assert.deepEqual(w.eventsOf('merge.refused').map((e) => [e.issueKey, e.repo]), [['K0', 'upstream/demo']]);
  w.ledger.release();
});

test('the fork comparison ignores case and honours an explicit fork', async () => {
  const w = makeWorld();
  assert.equal((await w.run({ fork: 'ME/Demo' })).merged, 1);
  const v = makeWorld();
  assertRefused(v, await v.run({ fork: 'someone/else' }), 'not_fork_repo');
  v.ledger.release();
  w.ledger.release();
});

test('a target whose clone URL names no GitHub fork is refused', async () => {
  const w = makeWorld({ autoMerge: true, cloneUrl: 'https://example.invalid/demo.git' });
  assertRefused(w, await w.run(), 'not_fork_repo');
  assert.deepEqual(w.calls, []);
  w.ledger.release();
});

test('a ledger URL that is not a GitHub pull request URL is refused', async () => {
  for (const bad of ['https://example.invalid/me/demo/pull/7', 'https://github.com/me/demo/issues/7', `${URL}/files`, '']) {
    const w = makeWorld();
    w.ledger.update('K1', { pr: { number: 7, url: bad } });
    assertRefused(w, await w.run(), 'no_pull_request');
    assert.deepEqual(w.calls, []);
    w.ledger.release();
  }
});

// ---------------------------------------------------------------------------------------------
// Already merged, idempotence
// ---------------------------------------------------------------------------------------------

test('a pull request that is already merged is recorded without calling merge', async () => {
  const w = makeWorld();
  w.prs[URL] = { ...openPr(), state: 'MERGED', mergeCommit: { oid: MERGE_SHA }, mergedAt: MERGED_AT };
  w.receipts = []; // a recorded fact needs no verification
  const s = await w.run();
  assert.deepEqual(s, { checked: 1, merged: 1, refused: {} });
  assert.deepEqual(w.mergeCalls, []);
  assert.deepEqual(w.entry('K1').merge, { sha: MERGE_SHA, mergedAt: new Date(MERGED_AT).toISOString() });
  const done = w.eventsOf('merge.done')[0];
  assert.equal(done.alreadyMerged, true);
  assert.equal(done.sha, MERGE_SHA);
  w.ledger.release();
});

test('an already merged pull request of a target without autoMerge is still left alone', async () => {
  const w = makeWorld(null);
  w.prs[URL] = { ...openPr(), state: 'MERGED', mergeCommit: { oid: MERGE_SHA }, mergedAt: MERGED_AT };
  assertRefused(w, await w.run(), 'auto_merge_disabled');
  w.ledger.release();
});

test('a merged pull request without a usable merge commit is an error, not a made-up record', async () => {
  for (const mergeCommit of [undefined, null, { oid: 'nothex' }]) {
    const w = makeWorld();
    w.prs[URL] = { ...openPr(), state: 'MERGED', mergeCommit, mergedAt: MERGED_AT };
    const s = await w.run();
    assert.deepEqual(s, { checked: 1, merged: 0, refused: {} });
    assert.equal(w.entry('K1').merge, undefined);
    assert.match(String(w.eventsOf('merge.error')[0].error), /no merge commit/);
    w.ledger.release();
  }
});

test('a missing or invalid mergedAt falls back to the clock', async () => {
  for (const mergedAt of [undefined, null, 'yesterday-ish']) {
    const w = makeWorld();
    w.prs[URL] = { ...openPr(), state: 'MERGED', mergeCommit: { oid: MERGE_SHA }, mergedAt };
    await w.run();
    assert.equal(w.entry('K1').merge?.mergedAt, new Date(NOW).toISOString());
    w.ledger.release();
  }
});

test('a second call is idempotent: nothing is merged twice', async () => {
  const w = makeWorld();
  assert.equal((await w.run()).merged, 1);
  const before = w.calls.length;
  const again = await w.run();
  assert.deepEqual(again, { checked: 1, merged: 0, refused: { already_merged: 1 } });
  assert.equal(w.calls.length, before, 'no gh call at all');
  assert.equal(w.mergeCalls.length, 1);
  assert.equal(w.eventsOf('merge.refused').at(-1)?.reason, 'already_merged');
  assert.deepEqual(w.entry('K1').merge, { sha: MERGE_SHA, mergedAt: new Date(MERGED_AT).toISOString() });
  w.ledger.release();
});

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

test('a failing gh pr merge is a merge.error with redacted output; the next pull request is still processed', async () => {
  const w = makeWorld();
  addPr(w.ledger, 'K2', URL2);
  let first = true;
  const base = w.options();
  const s = await w.run({
    run: async (o) => {
      if (o.command[2] === 'merge' && first) {
        first = false;
        return { ...OK_RUN, exitCode: 1, stderr: `GraphQL: head branch was modified\nBad credentials ${SECRET}\n` };
      }
      return base.run(o);
    },
  });
  assert.deepEqual(s, { checked: 2, merged: 1, refused: {} });
  assert.equal(w.entry('K1').merge, undefined);
  assert.ok(w.entry('K2').merge);
  const err = w.eventsOf('merge.error')[0];
  assert.equal(err.issueKey, 'K1');
  assert.match(String(err.error), /gh pr merge failed \(exit 1\)/);
  assert.ok(String(err.error).includes('[REDACTED]'));
  assert.ok(!JSON.stringify(w.events).includes(SECRET));
  w.ledger.release();
});

test('a merge that did not take effect is an error and is recorded on a later call', async () => {
  const w = makeWorld();
  w.mergeNoEffect = true;
  const s = await w.run();
  assert.deepEqual(s, { checked: 1, merged: 0, refused: {} });
  assert.equal(w.entry('K1').merge, undefined);
  assert.match(String(w.eventsOf('merge.error')[0].error), /not merged/);
  // The merge went through in the meantime.
  w.prs[URL] = { ...openPr(), state: 'MERGED', mergeCommit: { oid: MERGE_SHA }, mergedAt: MERGED_AT };
  const later = await w.run();
  assert.equal(later.merged, 1);
  assert.equal(w.mergeCalls.length, 1);
  assert.equal(w.eventsOf('merge.done')[0].alreadyMerged, true);
  w.ledger.release();
});

test('gh pr view failures and unusable output are merge.error and never a merge', async () => {
  const outputs: (ProcResult | string)[] = [
    { ...OK_RUN, exitCode: 1, stderr: 'HTTP 502' },
    { ...OK_RUN, exitCode: null, signal: 'SIGKILL', timedOut: true },
    'not json',
    '[]',
    JSON.stringify({ state: 'OPEN', headRefOid: 'zz' }),
  ];
  for (const out of outputs) {
    const w = makeWorld();
    const s = await w.run({
      run: async (o) => {
        w.calls.push([...o.command]);
        return typeof out === 'string' ? { ...OK_RUN, stdout: out } : out;
      },
    });
    assert.deepEqual(s, { checked: 1, merged: 0, refused: {} });
    assert.equal(w.eventsOf('merge.error').length, 1);
    assert.equal(w.mergeCalls.length, 0);
    assert.equal(w.eventsOf('merge.refused').length, 0);
    w.ledger.release();
  }
});

test('a Sonar outage is a merge.error for that pull request only; rejected credentials end the call', async () => {
  const w = makeWorld();
  addPr(w.ledger, 'K2', URL2);
  w.sonar.error = new SonarUnavailableError('503');
  const s = await w.run();
  assert.deepEqual(s, { checked: 2, merged: 0, refused: {} });
  assert.equal(w.eventsOf('merge.error').length, 2);
  assert.equal(w.mergeCalls.length, 0);

  w.sonar.error = new SonarAuthError('401');
  await assert.rejects(w.run(), SonarAuthError);
  assert.equal(w.eventsOf('merge.error').length, 3, 'logged before it ended the call');
  assert.equal(w.mergeCalls.length, 0);
  w.ledger.release();
});

// ---------------------------------------------------------------------------------------------
// Which entries
// ---------------------------------------------------------------------------------------------

test('only pr_opened entries of the target are looked at, in issue-key order', async () => {
  const w = makeWorld();
  addPr(w.ledger, 'A0', URL2);
  addPr(w.ledger, 'Z9', 'https://github.com/me/other/pull/1', 'other');
  w.ledger.addCandidate({
    issueKey: 'B1',
    target: 'demo',
    rule: 'r',
    file: 'f',
    line: null,
    message: 'm',
    severity: 'MAJOR',
    branch: 'b',
    worktree: 'w',
  });
  w.receipts = [receipt('A0'), receipt('K1')];
  const s = await w.run();
  assert.deepEqual(s, { checked: 2, merged: 2, refused: {} });
  assert.deepEqual(w.eventsOf('merge.checked').map((e) => e.issueKey), ['A0', 'K1']);
  assert.equal(w.entry('Z9').merge, undefined);
  assert.equal(w.entry('B1').merge, undefined);
  w.ledger.release();
});

test('an empty ledger yields an empty summary', async () => {
  const dir = freshDir();
  const ledger = Ledger.open({ dir, runId: 'r', budgetUsd: 1, maxPrs: 1, now: () => NOW });
  const w = makeWorld();
  const s = await mergeWhenGreen({ ...w.options(), ledger });
  assert.deepEqual(s, { checked: 0, merged: 0, refused: {} });
  assert.deepEqual(w.calls, []);
  ledger.release();
  w.ledger.release();
});

test('refusals of several entries are tallied by reason', async () => {
  const w = makeWorld();
  addPr(w.ledger, 'K2', URL2);
  w.prs[URL].mergeable = 'CONFLICTING';
  w.prs[URL2].mergeable = 'CONFLICTING';
  addPr(w.ledger, 'K3', 'https://github.com/me/demo/pull/9');
  w.prs['https://github.com/me/demo/pull/9'] = { ...openPr(), headRefOid: MOVED };
  w.receipts = [receipt('K1'), receipt('K2'), receipt('K3')];
  const s = await w.run();
  assert.deepEqual(s, { checked: 3, merged: 0, refused: { not_mergeable: 2, head_moved: 1 } });
  w.ledger.release();
});

// ---------------------------------------------------------------------------------------------
// Receipts on disk
// ---------------------------------------------------------------------------------------------

function writeJson(file: string, value: unknown): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

function entryOf(key: string, extra: Partial<LedgerEntry> = {}): LedgerEntry {
  return { issueKey: key, target: 'demo', state: 'pr_opened', ...extra } as LedgerEntry;
}

test('findReceipts reads the ledger receiptPath and the receipts of this and earlier runs, skipping unusable ones', () => {
  const cwd = freshDir();
  const runs = join(cwd, 'runs');
  const runDir = join(runs, '2025-12-17');
  writeJson(join(cwd, 'saved', 'K1.json'), receipt('K1', 'e'.repeat(40)));
  writeJson(join(runs, '2025-12-15', 'receipts', 'K1.json'), receipt('K1', 'f'.repeat(40)));
  writeJson(join(runs, '2025-12-16', 'receipts', 'K1-babysit-1.json'), receipt('K1', '1'.repeat(40)));
  writeJson(join(runDir, 'receipts', 'K1-babysit-2.json'), receipt('K1', '2'.repeat(40)));
  writeJson(join(runDir, 'receipts', 'K1-babysit-x.json'), receipt('K1', '3'.repeat(40))); // not a round number
  writeJson(join(runDir, 'receipts', 'K10.json'), receipt('K10', '4'.repeat(40))); // another entry
  writeJson(join(runDir, 'receipts', 'K1-babysit-3.json'), '{ torn');
  writeJson(join(runs, '2025-12-14', 'receipts', 'K1.json'), 'null');
  writeJson(join(runs, '2025-12-13', 'receipts', 'K1.json'), { schema: 'other' });
  writeFileSync(join(runs, 'ledger.json'), '{}'); // a file beside the runs is not a run
  const got = findReceipts(cwd, runDir, entryOf('K1', { receiptPath: 'saved/K1.json' }));
  assert.deepEqual(got.map((r) => r.patchSha[0]).sort(), ['1', '2', 'e', 'f']);
});

test('findReceipts ignores a receiptPath that escapes the repository and copes with missing directories', () => {
  const cwd = freshDir();
  writeJson(join(cwd, '..', `outside-${counter}.json`), receipt('K1'));
  assert.deepEqual(findReceipts(cwd, join(cwd, 'nowhere', 'run'), entryOf('K1', { receiptPath: `../outside-${counter}.json` })), []);
  assert.deepEqual(findReceipts(cwd, join(cwd, 'nowhere', 'run'), entryOf('K1', { receiptPath: 'missing.json' })), []);
  assert.deepEqual(findReceipts(cwd, join(cwd, 'nowhere', 'run'), entryOf('K1')), []);
  assert.deepEqual(findReceipts(cwd, join(cwd, 'nowhere', 'run'), entryOf('K1', { receiptPath: '' })), []);
  assert.deepEqual(findReceipts(cwd, join(cwd, 'nowhere', 'run'), entryOf('K1', { receiptPath: '.' })), []);
});

test('findReceipts maps an unsafe issue key to the file name the pipeline wrote', () => {
  const cwd = freshDir();
  const runDir = join(cwd, 'runs', 'r1');
  writeJson(join(runDir, 'receipts', 'AX_KEY.2.json'), receipt('AX/KEY.2'));
  writeJson(join(runDir, 'receipts', 'AX_KEY.2-babysit-1.json'), receipt('AX/KEY.2', MOVED));
  writeJson(join(runDir, 'receipts', 'AX_KEYx2-babysit-1.json'), receipt('AX/KEY.2', 'a'.repeat(40)));
  assert.equal(findReceipts(cwd, runDir, entryOf('AX/KEY.2')).length, 2);
});

test('without an injected lookup the receipts on disk decide, and a repair receipt vouches for the repaired head', async () => {
  const w = makeWorld();
  const { receipts: _unused, ...rest } = w.options();
  const runDir = join(w.dir, 'runs', 'now');
  const opts: MergeOptions = { ...rest, runDir };
  // Only the pipeline's receipt, which names the original patch: the head has moved since.
  writeJson(join(w.dir, 'runs', 'old', 'receipts', 'K1.json'), receipt('K1', MOVED));
  assertRefused(w, await mergeWhenGreen(opts), 'head_moved');
  // The babysitter repaired the pull request and its receipt names the new head.
  writeJson(join(w.dir, 'runs', 'old', 'receipts', 'K1-babysit-1.json'), receipt('K1', HEAD));
  const s = await mergeWhenGreen(opts);
  assert.equal(s.merged, 1);
  assert.equal(w.mergeCalls.length, 1);
  w.ledger.release();
});

test('without any receipt on disk nothing is merged', async () => {
  const w = makeWorld();
  const { receipts: _unused, ...rest } = w.options();
  assertRefused(w, await mergeWhenGreen(rest), 'no_passing_receipt');
  w.ledger.release();
});

// ---------------------------------------------------------------------------------------------
// Ledger compatibility
// ---------------------------------------------------------------------------------------------

test('an old ledger without any merge field loads, and the merge field round-trips', () => {
  const dir = freshDir();
  const entry = {
    issueKey: 'OLD1',
    target: 'demo',
    rule: 'python:S930',
    file: 'src/a.py',
    line: 3,
    message: 'm',
    severity: 'MAJOR',
    state: 'pr_opened',
    branch: 'vigil/demo/OLD1',
    worktree: '.work/demo/OLD1',
    pr: { number: 3, url: 'https://github.com/me/demo/pull/3' },
    babysit: { rounds: 1, lastObservedSha: HEAD, status: 'green', updatedAt: '2025-12-01T00:00:00.000Z' },
    attempts: 0,
    history: [{ state: 'pr_opened', at: '2025-12-01T00:00:00.000Z' }],
  };
  writeJson(join(dir, 'ledger.json'), {
    version: 1,
    run: { id: 'run-1', budgetUsd: 10, spentUsd: 0, prsOpened: 1, maxPrs: 5 },
    entries: { OLD1: entry },
  });
  const ledger = Ledger.open({ dir, runId: 'run-1', budgetUsd: 10, maxPrs: 5, now: () => NOW });
  assert.equal(ledger.require('OLD1').merge, undefined);
  assert.equal(ledger.require('OLD1').state, 'pr_opened');
  ledger.update('OLD1', { merge: { sha: MERGE_SHA, mergedAt: '2025-12-17T19:00:00.000Z' } });
  assert.equal(ledger.require('OLD1').state, 'pr_opened');
  ledger.release();
  const saved = JSON.parse(readFileSync(join(dir, 'ledger.json'), 'utf8')) as { entries: Record<string, LedgerEntry> };
  assert.deepEqual(saved.entries.OLD1.merge, { sha: MERGE_SHA, mergedAt: '2025-12-17T19:00:00.000Z' });
  assert.equal(saved.entries.OLD1.babysit?.rounds, 1);
});
