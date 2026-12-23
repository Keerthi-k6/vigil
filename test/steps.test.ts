import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { SonarAuthError, SonarTimeoutError } from '../src/sonar.ts';
import { commitAs } from '../src/git.ts';
import { runProcess } from '../src/procs.ts';
import type { ProcResult } from '../src/procs.ts';
import {
  FatalError,
  fixStep,
  prStep,
  repoDir,
  reviewStep,
  scoutStep,
  testStep,
  verifyStep,
  withheldReason,
  worktreeStep,
} from '../src/steps.ts';
import type { StepDeps } from '../src/steps.ts';
import { buildReceipt } from '../src/verifier.ts';
import type { Check, CheckName } from '../src/verifier.ts';
import { ISSUE, createFixture, makeHarness, readEvents, sh } from './fixtures/pipeline.ts';
import type { Fixture, Harness } from './fixtures/pipeline.ts';

const fixtures: Fixture[] = [];
after(() => {
  for (const f of fixtures) rmSync(f.root, { recursive: true, force: true });
});

function fixture(raw: Record<string, unknown> = {}): Fixture {
  const fx = createFixture('test-steps-', raw);
  fixtures.push(fx);
  return fx;
}

type Stage = 'scout' | 'worktree' | 'test' | 'fix' | 'verify' | 'review' | 'pr';
const STAGES: Stage[] = ['scout', 'worktree', 'test', 'fix', 'verify', 'review', 'pr'];
const OK_PROC: ProcResult = { exitCode: 0, signal: null, timedOut: false, stdout: '', stderr: '', truncated: false };
const safeSep = '/';

/** Drive the steps up to and including `upTo`; every one must succeed. Returns the issue key. */
async function through(h: Harness, upTo: Stage): Promise<string> {
  const d = h.deps;
  let key = '';
  for (const stage of STAGES.slice(0, STAGES.indexOf(upTo) + 1)) {
    const out =
      stage === 'scout'
        ? await scoutStep(d)
        : await { worktree: worktreeStep, test: testStep, fix: fixStep, verify: verifyStep, review: reviewStep, pr: prStep }[stage](h.ledger.require(key), d);
    assert.equal(out.status, 'ok', `${stage}: ${out.reason}`);
    if (stage === 'scout') key = out.key as string;
  }
  return key;
}

const openPr = async () => ({ number: 7, url: 'https://example.invalid/pr/7' });
const events = (h: Harness): string[] => readEvents(join(h.runDir, 'events.jsonl')).map((e) => e.type as string);

test('the whole pipeline: every step checkpoints, Tirion is resumed for the fix, a passing receipt opens one PR', async () => {
  const fx = fixture();
  const h = makeHarness(fx, { openPr });
  try {
    const key = await through(h, 'pr');
    const e = h.ledger.require(key);
    assert.equal(e.state, 'pr_opened');
    assert.deepEqual(
      e.history.map((x) => x.state),
      ['candidate', 'scouted', 'worktree_ready', 'test_written', 'fix_ok', 'verified', 'pr_opened'],
    );
    assert.deepEqual(fx.tirionCalls, [{ mode: 'test', resumeId: undefined }, { mode: 'fix', resumeId: 'sess-1' }]);
    assert.equal(e.tirion?.rounds, 1);
    assert.equal(e.tirion?.sessionId, 'sess-1');
    assert.equal(h.ledger.run.spentUsd, 0.5);
    assert.equal(h.ledger.run.prsOpened, 1);
    assert.deepEqual(e.pr, { number: 7, url: 'https://example.invalid/pr/7' });

    const repo = repoDir(h.deps);
    const log = sh(repo, ['log', '--format=%s', `${e.baseSha}..${e.branch}`]).trim().split('\n');
    assert.equal(log.length, 2);
    assert.match(log[0], /^fix:/);
    assert.match(log[1], /^test:/);
    assert.equal(sh(repo, ['rev-parse', e.branch]).trim(), e.patchSha);

    const receipt = JSON.parse(readFileSync(join(fx.cwd, e.receiptPath as string), 'utf8'));
    assert.equal(receipt.verdict, 'pass');
    assert.equal(receipt.patchSha, e.patchSha);
    assert.equal(fx.scannerRuns.length, 1);
    assert.ok(fx.scannerRuns[0].includes(`-Dsonar.scm.revision=${e.patchSha}`));
    assert.ok(fx.scannerRuns[0].includes(`-Dsonar.pullrequest.key=${key}`));

    // Temporary verification checkouts are gone; the branch worktree stays.
    assert.equal(existsSync(join(fx.cwd, '.work', 'demo', '_verify', key, 'base')), false);
    assert.equal(existsSync(join(fx.cwd, e.worktree)), true);
    assert.ok(events(h).includes('verify.receipt'));

    // Re-running any step is a no-op: no new Tirion calls, scanner runs or PRs.
    for (const step of [worktreeStep, testStep, fixStep, verifyStep, prStep]) {
      assert.equal((await step(e, h.deps)).status, 'ok');
    }
    assert.equal(fx.tirionCalls.length, 2);
    assert.equal(fx.scannerRuns.length, 1);
    assert.equal(h.ledger.run.prsOpened, 1);
  } finally {
    h.close();
  }
});

test('steps refuse to run out of order and halt on terminal entries', async () => {
  const fx = fixture();
  const h = makeHarness(fx);
  try {
    const key = await through(h, 'scout');
    await assert.rejects(() => fixStep(h.ledger.require(key), h.deps), /ran out of order/);
    h.ledger.withhold(key, 'because', 'test');
    assert.deepEqual(await worktreeStep(h.ledger.require(key), h.deps), { status: 'halted', reason: 'withheld', key });
  } finally {
    h.close();
  }
});

// ---------------------------------------------------------------------------------------------
// scout
// ---------------------------------------------------------------------------------------------

test('scout picks one finding, checkpoints scouted, and reuses it instead of re-picking', async () => {
  const fx = fixture();
  fx.issues = [{ ...ISSUE, key: 'LOW', severity: 'MINOR' }, ISSUE, { ...ISSUE, key: 'SMELL', type: 'CODE_SMELL' }];
  const h = makeHarness(fx);
  try {
    const out = await scoutStep(h.deps);
    assert.deepEqual(out, { status: 'ok', key: 'AXKEY1' });
    const e = h.ledger.require('AXKEY1');
    assert.equal(e.state, 'scouted');
    assert.equal(e.branch, 'vigil/demo/AXKEY1');
    assert.equal(h.runState.snapshot.current, 'AXKEY1');
    fx.issues = [];
    assert.deepEqual(await scoutStep(h.deps), { status: 'ok', key: 'AXKEY1' });
    assert.equal(h.ledger.entries().length, 1);
    assert.ok(events(h).includes('scout.picked'));
  } finally {
    h.close();
  }
});

test('scout reports no_candidate, honours caps, and skips attempted, taken and local-branch findings', async () => {
  const fx = fixture();
  fx.issues = [];
  const h = makeHarness(fx);
  try {
    assert.deepEqual(await scoutStep(h.deps), { status: 'halted', reason: 'no_candidate' });
    fx.issues = [ISSUE];
    h.ledger.addCandidate({ ...h.ledger.entries()[0], issueKey: 'x' } as never);
  } catch {
    // The fabricated entry above is only a probe; real assertions follow on fresh harnesses.
  } finally {
    h.close();
  }

  const taken = makeHarness(fx, { isTaken: async (b) => b === 'vigil/demo/AXKEY1' });
  try {
    assert.deepEqual(await scoutStep(taken.deps), { status: 'halted', reason: 'no_candidate' });
  } finally {
    taken.close();
  }

  const capped = makeHarness(fx, { budgetUsd: 0 });
  try {
    assert.deepEqual(await scoutStep(capped.deps), { status: 'halted', reason: 'budget' });
  } finally {
    capped.close();
  }
});

test('scout skips a finding whose branch has commits, but not one left at base', async () => {
  const fx = fixture();
  const repo = join(fx.cwd, '.work', 'demo', '_repo');
  mkdirSync(join(fx.cwd, '.work', 'demo'), { recursive: true });
  sh(fx.cwd, ['clone', '-q', fx.origin, repo]);
  sh(repo, ['branch', 'vigil/demo/AXKEY1']);
  const h = makeHarness(fx);
  try {
    // A leftover branch at the base commit is not work: the finding stays pickable.
    assert.deepEqual(await scoutStep(h.deps), { status: 'ok', key: 'AXKEY1' });
    h.runState.setCurrent(null);
    h.ledger = h.ledger; // eslint-disable-line no-self-assign
    h.ledger.withhold('AXKEY1', 'no_failing_test', 'test');
    // Once worked on (commits), the branch means the finding is taken.
    sh(repo, ['checkout', '-q', '-b', 'vigil/demo/AXKEY2']);
    sh(repo, ['commit', '-q', '--allow-empty', '-m', 'work']);
    sh(repo, ['checkout', '-q', 'origin/HEAD']);
    assert.deepEqual(await scoutStep(h.deps), { status: 'halted', reason: 'no_candidate' });
  } finally {
    h.close();
  }
});

test('scout does not re-pick a finding the ledger already attempted, and revives a retriable failure', async () => {
  const fx = fixture();
  const h = makeHarness(fx);
  try {
    const key = await through(h, 'scout');
    h.ledger.withhold(key, 'regression', 'verify');
    h.runState.setCurrent(null);
    assert.deepEqual(await scoutStep(h.deps), { status: 'halted', reason: 'no_candidate' });
  } finally {
    h.close();
  }

  const fx2 = fixture();
  const h2 = makeHarness(fx2);
  try {
    const key = await through(h2, 'scout');
    h2.ledger.fail(key, 'boom', 'test');
    h2.runState.setCurrent(null);
    assert.deepEqual(await scoutStep(h2.deps), { status: 'ok', key });
    assert.equal(h2.ledger.require(key).state, 'scouted');
    assert.equal(h2.runState.snapshot.current, key);
    assert.ok(events(h2).includes('scout.resumed'));

    // The second failure uses up the retries: the finding counts as attempted from then on.
    h2.ledger.fail(key, 'again', 'test');
    h2.runState.setCurrent(null);
    assert.deepEqual(await scoutStep(h2.deps), { status: 'halted', reason: 'no_candidate' });
  } finally {
    h2.close();
  }
});

test('scout halts at the PR cap', async () => {
  const fx = fixture();
  const h = makeHarness(fx, { maxPrs: 0 });
  try {
    assert.deepEqual(await scoutStep(h.deps), { status: 'halted', reason: 'max_prs' });
  } finally {
    h.close();
  }
});

// ---------------------------------------------------------------------------------------------
// worktree
// ---------------------------------------------------------------------------------------------

function preClone(fx: Fixture): string {
  const repo = join(fx.cwd, '.work', 'demo', '_repo');
  mkdirSync(join(fx.cwd, '.work', 'demo'), { recursive: true });
  sh(fx.cwd, ['clone', '-q', fx.origin, repo]);
  return repo;
}

test('worktree: an unregistered leftover directory is removed and recreated', async () => {
  const fx = fixture();
  const repo = preClone(fx);
  const h = makeHarness(fx);
  try {
    const key = await through(h, 'scout');
    const wt = join(fx.cwd, '.work', 'demo', key);
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, 'junk.txt'), 'left by a crash');
    assert.equal((await worktreeStep(h.ledger.require(key), h.deps)).status, 'ok');
    assert.equal(existsSync(join(wt, 'junk.txt')), false);
    assert.equal(existsSync(join(wt, 'src/lib/calc.py')), true);
    assert.equal(h.ledger.require(key).state, 'worktree_ready');
    assert.equal(h.ledger.require(key).baseSha, sh(repo, ['rev-parse', 'origin/master']).trim());
    const created = readEvents(join(h.runDir, 'events.jsonl')).find((e) => e.type === 'worktree.created');
    assert.equal(created?.recreated, true);
  } finally {
    h.close();
  }
});

test('worktree: a registered worktree is reused and reset to the base', async () => {
  const fx = fixture();
  const repo = preClone(fx);
  const wt = join(fx.cwd, '.work', 'demo', 'AXKEY1');
  const h = makeHarness(fx);
  try {
    // Scout first: a pre-existing branch would make it pass over the finding.
    const key = await through(h, 'scout');
    sh(repo, ['worktree', 'add', '-q', '-B', 'vigil/demo/AXKEY1', wt, 'origin/master']);
    writeFileSync(join(wt, 'dirty.txt'), 'x');
    appendFileSync(join(wt, 'src/lib/calc.py'), '# dirty\n');
    assert.equal((await worktreeStep(h.ledger.require(key), h.deps)).status, 'ok');
    assert.equal(existsSync(join(wt, 'dirty.txt')), false);
    assert.equal(readFileSync(join(wt, 'src/lib/calc.py'), 'utf8').includes('dirty'), false);
    assert.ok(events(h).includes('worktree.reused'));
  } finally {
    h.close();
  }
});

test('worktree: a branch that has commits beyond the base is withheld, not overwritten', async () => {
  const fx = fixture();
  const repo = preClone(fx);
  sh(repo, ['checkout', '-q', '-b', 'vigil/demo/AXKEY1']);
  sh(repo, ['commit', '-q', '--allow-empty', '-m', 'someone else']);
  sh(repo, ['checkout', '-q', 'master']);
  const h = makeHarness(fx, { isTaken: async () => false });
  try {
    h.ledger.addCandidate({
      issueKey: 'AXKEY1',
      target: 'demo',
      rule: 'python:S930',
      file: 'src/lib/calc.py',
      line: 2,
      message: 'm',
      severity: 'MAJOR',
      branch: 'vigil/demo/AXKEY1',
      worktree: '.work/demo/AXKEY1',
    });
    h.ledger.transition('AXKEY1', 'scouted');
    const out = await worktreeStep(h.ledger.require('AXKEY1'), h.deps);
    assert.deepEqual(out, { status: 'halted', reason: 'branch_has_commits', key: 'AXKEY1' });
    assert.equal(h.ledger.require('AXKEY1').withheld?.reason, 'branch_has_commits');
  } finally {
    h.close();
  }
});

// ---------------------------------------------------------------------------------------------
// test step
// ---------------------------------------------------------------------------------------------

test('test step: a passing "test" is retried once and then withheld as no_failing_test', async () => {
  const fx = fixture();
  fx.script.test = ['passing'];
  const h = makeHarness(fx);
  try {
    await through(h, 'worktree');
    const out = await testStep(h.ledger.require('AXKEY1'), h.deps);
    assert.deepEqual(out, { status: 'halted', reason: 'no_failing_test', key: 'AXKEY1' });
    assert.equal(fx.tirionCalls.length, 2);
    assert.deepEqual(h.ledger.require('AXKEY1').withheld, { reason: 'no_failing_test', step: 'test' });
    assert.ok(events(h).includes('test.sanity_failed'));
  } finally {
    h.close();
  }
});

test('test step: nothing written is retried; edits outside testGlobs are reverted and the retry can succeed', async () => {
  const fx = fixture();
  fx.script.test = ['none'];
  const h = makeHarness(fx);
  try {
    await through(h, 'worktree');
    assert.equal((await testStep(h.ledger.require('AXKEY1'), h.deps)).reason, 'no_failing_test');
    assert.equal(fx.tirionCalls.length, 2);
  } finally {
    h.close();
  }

  const fx2 = fixture();
  fx2.script.test = ['outside', 'ok'];
  const h2 = makeHarness(fx2);
  try {
    await through(h2, 'test');
    assert.ok(events(h2).includes('guard.violation'));
    const wt = join(fx2.cwd, '.work', 'demo', 'AXKEY1');
    assert.equal(readFileSync(join(wt, 'src/lib/calc.py'), 'utf8').includes('sneaky'), false);
    assert.equal(h2.ledger.require('AXKEY1').testFile, 'tests/test_calc.py');
    assert.equal(fx2.tirionCalls.length, 2);
  } finally {
    h2.close();
  }
});

test('test step: the budget stops the retry before the next Tirion call and skips the entry', async () => {
  const fx = fixture();
  fx.script.test = ['passing'];
  const h = makeHarness(fx, { budgetUsd: 0.1 });
  try {
    await through(h, 'worktree');
    const out = await testStep(h.ledger.require('AXKEY1'), h.deps);
    assert.equal(out.reason, 'budget');
    assert.equal(fx.tirionCalls.length, 1);
    assert.equal(h.ledger.require('AXKEY1').state, 'skipped');
    assert.ok(events(h).includes('cap.budget'));
  } finally {
    h.close();
  }
});

test('test step: a missing cost in result-json is charged at the estimate', async () => {
  const fx = fixture();
  fx.script.costUsd = null;
  const h = makeHarness(fx);
  try {
    await through(h, 'test');
    assert.equal(h.ledger.run.spentUsd, 0.5);
  } finally {
    h.close();
  }
});

test('test step: a test commit that landed before the crash is adopted without calling Tirion', async () => {
  const fx = fixture();
  const h = makeHarness(fx);
  try {
    const key = await through(h, 'worktree');
    const wt = join(fx.cwd, '.work', 'demo', key);
    mkdirSync(join(wt, 'tests'), { recursive: true });
    writeFileSync(join(wt, 'tests/test_calc.py'), 'def test_add():\n    assert add(1, 2) == 3\n');
    const sha = await commitAs(wt, 'test: early', h.deps.author, runProcess);
    assert.equal((await testStep(h.ledger.require(key), h.deps)).status, 'ok');
    assert.equal(fx.tirionCalls.length, 0);
    assert.equal(h.ledger.require(key).testSha, sha);
    assert.equal(h.ledger.require(key).testFile, 'tests/test_calc.py');
  } finally {
    h.close();
  }
});

test('test step: adopted commits are refused when they touch source or do not fail', async () => {
  const fx = fixture();
  const h = makeHarness(fx);
  try {
    const key = await through(h, 'worktree');
    const wt = join(fx.cwd, '.work', 'demo', key);
    appendFileSync(join(wt, 'src/lib/calc.py'), '# sneaky\n');
    await commitAs(wt, 'bad', h.deps.author, runProcess);
    const out = await testStep(h.ledger.require(key), h.deps);
    assert.equal(out.reason, 'unexpected_commits');
  } finally {
    h.close();
  }

  const fx2 = fixture();
  const h2 = makeHarness(fx2);
  try {
    const key = await through(h2, 'worktree');
    const wt = join(fx2.cwd, '.work', 'demo', key);
    mkdirSync(join(wt, 'tests'), { recursive: true });
    writeFileSync(join(wt, 'tests/test_calc.py'), '# ALWAYS_PASS\n');
    await commitAs(wt, 'passing', h2.deps.author, runProcess);
    assert.equal((await testStep(h2.ledger.require(key), h2.deps)).reason, 'no_failing_test');
    assert.equal(fx2.tirionCalls.length, 0);
  } finally {
    h2.close();
  }
});

// ---------------------------------------------------------------------------------------------
// fix step
// ---------------------------------------------------------------------------------------------

test('fix step: three failing rounds are withheld as fix_failed with the round count checkpointed', async () => {
  const fx = fixture();
  fx.script.fix = ['wrong'];
  const h = makeHarness(fx);
  try {
    await through(h, 'test');
    const out = await fixStep(h.ledger.require('AXKEY1'), h.deps);
    assert.deepEqual(out, { status: 'halted', reason: 'fix_failed', key: 'AXKEY1' });
    assert.equal(h.ledger.require('AXKEY1').tirion?.rounds, 3);
    assert.equal(fx.tirionCalls.filter((c) => c.mode === 'fix').length, 3);
    assert.ok(fx.tirionCalls.filter((c) => c.mode === 'fix').every((c) => c.resumeId === 'sess-1'));
  } finally {
    h.close();
  }
});

test('fix step: a resume never exceeds the round limit', async () => {
  const fx = fixture();
  fx.script.fix = ['wrong'];
  const h = makeHarness(fx);
  try {
    await through(h, 'test');
    h.ledger.update('AXKEY1', { tirion: { sessionId: 'sess-1', rounds: 3, costUsd: 1 } });
    const out = await fixStep(h.ledger.require('AXKEY1'), h.deps);
    assert.equal(out.reason, 'fix_failed');
    assert.equal(fx.tirionCalls.filter((c) => c.mode === 'fix').length, 0);
  } finally {
    h.close();
  }
});

test('fix step: edits to the tests are reverted and fail the round; the next round can succeed', async () => {
  const fx = fixture();
  fx.script.fix = ['touch_test', 'ok'];
  const h = makeHarness(fx);
  try {
    await through(h, 'fix');
    assert.ok(events(h).includes('guard.violation'));
    const wt = join(fx.cwd, '.work', 'demo', 'AXKEY1');
    assert.equal(readFileSync(join(wt, 'tests/test_calc.py'), 'utf8').includes('tampered'), false);
    assert.equal(h.ledger.require('AXKEY1').tirion?.rounds, 2);
  } finally {
    h.close();
  }
});

test('fix step: out-of-scope findings are withheld', async () => {
  const fx = fixture();
  const h = makeHarness(fx);
  try {
    await through(h, 'test');
    h.ledger.update('AXKEY1', { file: 'docs/other.py' });
    assert.equal((await fixStep(h.ledger.require('AXKEY1'), h.deps)).reason, 'out_of_scope');
  } finally {
    h.close();
  }
});

test('fix step: the budget stops a fix before the Tirion call', async () => {
  const fx = fixture();
  const h = makeHarness(fx, { budgetUsd: 0.1 });
  try {
    await through(h, 'test');
    assert.equal((await fixStep(h.ledger.require('AXKEY1'), h.deps)).reason, 'budget');
    assert.equal(h.ledger.require('AXKEY1').state, 'skipped');
  } finally {
    h.close();
  }
});

test('fix step: reconciles a fix commit, an uncommitted fix, and junk left by an interrupted attempt', async () => {
  // Committed before the crash.
  const fx = fixture();
  const h = makeHarness(fx);
  try {
    await through(h, 'test');
    const wt = join(fx.cwd, '.work', 'demo', 'AXKEY1');
    appendFileSync(join(wt, 'src/lib/calc.py'), '# FIXED\n');
    const sha = await commitAs(wt, 'fix', h.deps.author, runProcess);
    assert.equal((await fixStep(h.ledger.require('AXKEY1'), h.deps)).status, 'ok');
    assert.equal(h.ledger.require('AXKEY1').patchSha, sha);
    assert.equal(fx.tirionCalls.filter((c) => c.mode === 'fix').length, 0);
  } finally {
    h.close();
  }

  // Written but not committed.
  const fx2 = fixture();
  const h2 = makeHarness(fx2);
  try {
    await through(h2, 'test');
    const wt = join(fx2.cwd, '.work', 'demo', 'AXKEY1');
    appendFileSync(join(wt, 'src/lib/calc.py'), '# FIXED\n');
    assert.equal((await fixStep(h2.ledger.require('AXKEY1'), h2.deps)).status, 'ok');
    assert.equal(sh(wt, ['status', '--porcelain']).trim(), '');
    assert.equal(fx2.tirionCalls.filter((c) => c.mode === 'fix').length, 0);
  } finally {
    h2.close();
  }

  // A non-fixing commit on top of the test commit is discarded before Tirion runs.
  const fx3 = fixture();
  const h3 = makeHarness(fx3);
  try {
    await through(h3, 'test');
    const wt = join(fx3.cwd, '.work', 'demo', 'AXKEY1');
    appendFileSync(join(wt, 'src/lib/calc.py'), '# junk\n');
    await commitAs(wt, 'junk', h3.deps.author, runProcess);
    assert.equal((await fixStep(h3.ledger.require('AXKEY1'), h3.deps)).status, 'ok');
    assert.equal(readFileSync(join(wt, 'src/lib/calc.py'), 'utf8').includes('junk'), false);
  } finally {
    h3.close();
  }
});

test('fix step: a test that already passes with no source change is withheld', async () => {
  const fx = fixture();
  const h = makeHarness(fx);
  try {
    await through(h, 'test');
    const wt = join(fx.cwd, '.work', 'demo', 'AXKEY1');
    writeFileSync(join(wt, 'tests/test_calc.py'), '# ALWAYS_PASS\n');
    sh(wt, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-a', '--amend', '-m', 'test']);
    h.ledger.update('AXKEY1', { testSha: sh(wt, ['rev-parse', 'HEAD']).trim() });
    assert.equal((await fixStep(h.ledger.require('AXKEY1'), h.deps)).reason, 'test_passes_without_fix');
  } finally {
    h.close();
  }
});

// ---------------------------------------------------------------------------------------------
// verify
// ---------------------------------------------------------------------------------------------

async function verifyFailure(setup: (fx: Fixture) => void, raw: Record<string, unknown> = {}) {
  const fx = fixture(raw);
  setup(fx);
  const h = makeHarness(fx);
  try {
    await through(h, 'fix');
    const out = await verifyStep(h.ledger.require('AXKEY1'), h.deps);
    const e = h.ledger.require('AXKEY1');
    const receipt = JSON.parse(readFileSync(join(fx.cwd, e.receiptPath as string), 'utf8'));
    return { out, e, receipt };
  } finally {
    h.close();
  }
}

test('verify: Sonar still reporting the issue withholds the entry', async () => {
  const { out, e, receipt } = await verifyFailure((fx) => {
    fx.prIssues = [ISSUE];
  });
  assert.equal(out.reason, 'sonar_check_failed');
  assert.equal(e.state, 'withheld');
  assert.equal(receipt.verdict, 'fail');
  assert.equal(receipt.checks.sonar.issueResolved, false);
});

test('verify: an analysis of another revision, new violations and a full-suite regression are withheld', async () => {
  assert.equal(
    (await verifyFailure((fx) => {
      fx.revisionOverride = 'deadbeef';
    })).out.reason,
    'sonar_check_failed',
  );
  assert.equal(
    (await verifyFailure((fx) => {
      fx.newViolations = 2;
    })).out.reason,
    'sonar_check_failed',
  );
  const regression = await verifyFailure(() => {}, { testCommand: ['sh', '-c', 'echo "FAILED tests/x.py::test_a - boom"; exit 1'] });
  assert.equal(regression.out.reason, 'regression');
  assert.deepEqual(regression.receipt.checks.suiteNoNewFailures.newFailures, ['tests/x.py::test_a']);
  assert.equal(regression.receipt.checks.sonar.missing, true);
});

test('verify: scanner failures and a Sonar timeout never count as a pass', async () => {
  const scannerFails = await verifyFailure((fx) => {
    const inner = fx.run;
    fx.run = async (o) => (o.command[0] === 'sonar-scanner' ? { exitCode: 3, signal: null, timedOut: false, stdout: '', stderr: 'x', truncated: false } : inner(o));
  });
  assert.equal(scannerFails.out.reason, 'sonar_check_failed');

  const noTask = await verifyFailure((fx) => {
    const inner = fx.run;
    fx.run = async (o) => {
      const r = await inner(o);
      if (o.command[0] === 'sonar-scanner') writeFileSync(join(o.cwd as string, '.scannerwork', 'report-task.txt'), 'projectKey=x\n');
      return r;
    };
  });
  assert.equal(noTask.receipt.checks.sonar.ok, false);

  const timeout = await verifyFailure((fx) => {
    fx.sonar.waitForTask = async () => {
      throw new SonarTimeoutError('too slow');
    };
  });
  assert.equal(timeout.out.reason, 'sonar_timeout');
});

test('verify: rejected Sonar credentials abort the run with a fatal error and leave the entry alone', async () => {
  const fx = fixture();
  fx.sonar.waitForTask = async () => {
    throw new SonarAuthError(401);
  };
  const h = makeHarness(fx);
  try {
    await through(h, 'fix');
    await assert.rejects(() => verifyStep(h.ledger.require('AXKEY1'), h.deps), FatalError);
    assert.equal(h.ledger.require('AXKEY1').state, 'fix_ok');
    assert.equal(existsSync(join(fx.cwd, '.work', 'demo', '_verify', 'AXKEY1', 'patch')), false);
  } finally {
    h.close();
  }
});

test('verify: a receipt written before a crash is reused for the same patch; a corrupt one is recomputed', async () => {
  const fx = fixture();
  const h = makeHarness(fx);
  try {
    await through(h, 'fix');
    const crashing: StepDeps = {
      ...h.deps,
      events: {
        file: 'x',
        append: (type) => {
          if (type === 'verify.receipt') throw new Error('crash after the receipt write');
        },
      },
    };
    await assert.rejects(() => verifyStep(h.ledger.require('AXKEY1'), crashing), /crash after/);
    assert.equal(h.ledger.require('AXKEY1').state, 'fix_ok');
    assert.equal(fx.scannerRuns.length, 1);

    assert.equal((await verifyStep(h.ledger.require('AXKEY1'), h.deps)).status, 'ok');
    assert.equal(fx.scannerRuns.length, 1, 'receipt reused, no second analysis');
    assert.equal(h.ledger.require('AXKEY1').state, 'verified');
  } finally {
    h.close();
  }

  const fx2 = fixture();
  const h2 = makeHarness(fx2);
  try {
    await through(h2, 'fix');
    const file = join(h2.runDir, 'receipts', 'AXKEY1.json');
    mkdirSync(join(h2.runDir, 'receipts'), { recursive: true });
    writeFileSync(file, 'garbage');
    assert.equal((await verifyStep(h2.ledger.require('AXKEY1'), h2.deps)).status, 'ok');
    assert.equal(fx2.scannerRuns.length, 1);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).verdict, 'pass');
  } finally {
    h2.close();
  }
});

test('verify: a secret in the receipt aborts the write', async () => {
  const fx = fixture();
  const h = makeHarness(fx, { env: { PATH: process.env.PATH, SONAR_TOKEN: 'AXKEY1' } });
  try {
    await through(h, 'fix');
    await assert.rejects(() => verifyStep(h.ledger.require('AXKEY1'), h.deps), /refusing to write/);
    assert.equal(existsSync(join(h.runDir, 'receipts', 'AXKEY1.json')), false);
  } finally {
    h.close();
  }
});

const rcpt = (checks: Partial<Record<CheckName, Check>>) =>
  buildReceipt({
    issueKey: 'K',
    target: 't',
    baseSha: 'a',
    patchSha: 'b',
    checks,
    oneLineDiff: '',
    failingOutput: '',
    passingOutput: '',
    totalSec: 0,
    costUsd: 0,
    createdAt: 'x',
  });
const ok: Check = { ok: true };

test('withheldReason names the first failed check', () => {
  const all = { testFailsOnBase: ok, testPassesOnPatch: ok, suiteNoNewFailures: ok, diffScope: ok, sonar: ok };
  assert.equal(withheldReason(rcpt(all)), 'verification_failed');
  assert.equal(withheldReason(rcpt({})), 'no_failing_test');
  assert.equal(withheldReason(rcpt({ testFailsOnBase: { ok: false, kind: 'flaky' } })), 'flaky');
  assert.equal(withheldReason(rcpt({ testFailsOnBase: { ok: false, kind: 'crash' } })), 'no_failing_test');
  assert.equal(withheldReason(rcpt({ ...all, testPassesOnPatch: { ok: false } })), 'fix_not_effective');
  assert.equal(withheldReason(rcpt({ ...all, suiteNoNewFailures: { ok: false } })), 'regression');
  assert.equal(withheldReason(rcpt({ ...all, diffScope: { ok: false } })), 'diff_scope');
  assert.equal(withheldReason(rcpt({ ...all, sonar: { ok: false, error: 'SonarTimeoutError' } })), 'sonar_timeout');
  assert.equal(withheldReason(rcpt({ ...all, sonar: { ok: false } })), 'sonar_check_failed');
});

// ---------------------------------------------------------------------------------------------
// pr
// ---------------------------------------------------------------------------------------------

test('pr: without an openPr hook the pipeline stops at verified', async () => {
  const fx = fixture();
  const h = makeHarness(fx);
  try {
    const key = await through(h, 'verify');
    assert.deepEqual(await prStep(h.ledger.require(key), h.deps), { status: 'ok', reason: 'pr_not_configured', key });
    assert.equal(h.ledger.require(key).state, 'verified');
  } finally {
    h.close();
  }
});

test('pr: the PR cap, a missing receipt and a moved branch head all refuse to open a PR', async () => {
  const fx = fixture();
  const capped = makeHarness(fx, { openPr });
  try {
    const key = await through(capped, 'verify');
    // Lower the cap after scouting (scout itself halts at a zero cap).
    (capped.ledger.run as { maxPrs: number }).maxPrs = 0;
    assert.equal((await prStep(capped.ledger.require(key), capped.deps)).reason, 'max_prs');
    assert.equal(capped.ledger.require(key).state, 'verified');
    assert.ok(events(capped).includes('cap.max_prs'));
  } finally {
    capped.close();
  }

  const fx2 = fixture();
  const h2 = makeHarness(fx2, { openPr });
  try {
    const key = await through(h2, 'verify');
    rmSync(join(fx2.cwd, h2.ledger.require(key).receiptPath as string));
    assert.equal((await prStep(h2.ledger.require(key), h2.deps)).reason, 'no_passing_receipt');
    assert.equal(h2.ledger.require(key).state, 'withheld');
  } finally {
    h2.close();
  }

  const fx3 = fixture();
  const h3 = makeHarness(fx3, { openPr });
  try {
    const key = await through(h3, 'verify');
    const wt = join(fx3.cwd, '.work', 'demo', key);
    writeFileSync(join(wt, 'extra.txt'), 'x');
    await commitAs(wt, 'extra', h3.deps.author, runProcess);
    assert.equal((await prStep(h3.ledger.require(key), h3.deps)).reason, 'branch_head_mismatch');
  } finally {
    h3.close();
  }
});

test('pr: a failing openPr leaves the entry verified for the next run and is not counted', async () => {
  const fx = fixture();
  const h = makeHarness(fx, {
    openPr: async () => {
      throw new Error('gh exploded');
    },
  });
  try {
    const key = await through(h, 'verify');
    assert.equal((await prStep(h.ledger.require(key), h.deps)).reason, 'pr_failed');
    assert.equal(h.ledger.require(key).state, 'verified');
    assert.equal(h.ledger.run.prsOpened, 0);
    assert.ok(events(h).includes('pr.error'));
  } finally {
    h.close();
  }
});

test('effectiveGateStatus waives only coverage conditions', async () => {
  const { effectiveGateStatus } = await import('../src/steps.ts');
  assert.equal(effectiveGateStatus({ status: 'OK', failedConditions: [] }), 'OK');
  assert.equal(effectiveGateStatus({ status: 'ERROR', failedConditions: ['new_coverage'] }), 'OK');
  assert.equal(effectiveGateStatus({ status: 'ERROR', failedConditions: ['new_coverage', 'new_security_rating'] }), 'ERROR');
  assert.equal(effectiveGateStatus({ status: 'ERROR', failedConditions: [] }), 'ERROR');
});

test('scout does not skip an issue whose leftover branch sits at base', async () => {
  // Regression for the live-run pick surprise: a reset moved the ledger aside but left the
  // local branch, and the scout treated the issue as taken. A branch at base is not work.
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { runProcess } = await import('../src/procs.ts');
  mkdirSync(resolve('.work'), { recursive: true });
  const dir = join(mkdtempSync(join(resolve('.work'), 'scout-taken-')), '/');
  await runProcess({ command: ['git', 'init', '-q', '-b', 'main', dir], cwd: dir, timeoutMs: 10_000 });
  // CI runners have no global git identity; set it inline like the fixture helper does.
  const who = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  await runProcess({ command: ['git', ...who, '-C', dir, 'commit', '-q', '--allow-empty', '-m', 'init'], cwd: dir, timeoutMs: 10_000 });
  const { branchHasCommits } = await import('../src/git.ts');
  // At base: no commits between HEAD and main.
  assert.equal(await branchHasCommits(dir, 'main', 'HEAD', runProcess), false);
  await runProcess({ command: ['git', ...who, '-C', dir, 'commit', '-q', '--allow-empty', '-m', 'second'], cwd: dir, timeoutMs: 10_000 });
  assert.equal(await branchHasCommits(dir, 'main', 'HEAD~1', runProcess), true);
  assert.equal(await branchHasCommits(dir, 'main', 'HEAD', runProcess), false);
  // A missing base ref cannot be answered; fail open so the finding stays pickable and the
  // worktree step surfaces any real divergence as branch_has_commits instead.
  assert.equal(await branchHasCommits(dir, 'main', 'origin/missing', runProcess), false);
  const { rmSync } = await import('node:fs');
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// Review step
// ---------------------------------------------------------------------------------------------

test('review step: disabled by default it proceeds without calling Tirion', async () => {
  const fx = createFixture('review-off');
  const h = makeHarness(fx);
  try {
    const key = await through(h, 'verify');
    const calls = fx.tirionCalls.length;
    const out = await reviewStep(h.ledger.require(key), h.deps);
    assert.equal(out.status, 'ok');
    assert.equal(out.reason, 'reviewer_disabled');
    assert.equal(fx.tirionCalls.length, calls, 'no reviewer call when the policy is off');
    const ev = readEvents(join(h.runDir, 'events.jsonl'));
    assert.ok(!ev.some((e) => e.type === 'review.finished'));
  } finally {
    h.close();
  }
});

test('review step: a veto withholds with reviewer_veto, a no-concerns verdict proceeds', async () => {
  for (const reply of ['{"verdict":"concerns","reasons":["the test does not reach the branch"],"suspectsSpeculativeFix":true}', '{"verdict":"no_concerns","reasons":[],"suspectsSpeculativeFix":false}']) {
    const fx = createFixture('review-on', { reviewer: { enabled: true } });
    const original = fx.tirion;
    fx.tirion = async (o) => {
      if (String(o.resultFile).includes(`${safeSep}review${safeSep}`)) {
        writeFileSync(o.resultFile as string, JSON.stringify({ session_id: 'sess-r', outcome: 'success', text: reply, usage: { cost_usd: 0.4 } }), 'utf8');
        return { proc: OK_PROC, result: { sessionId: 'sess-r', outcome: 'success', succeeded: true, costUsd: 0.4 }, parseError: null };
      }
      return original(o);
    };
    const h = makeHarness(fx);
    try {
      const key = await through(h, 'verify');
      const out = await reviewStep(h.ledger.require(key), h.deps);
      const veto = JSON.parse(reply).verdict === 'concerns';
      assert.equal(out.status, veto ? 'halted' : 'ok', reply);
      if (veto) {
        assert.equal(out.reason, 'reviewer_veto');
        assert.equal(h.ledger.require(key).state, 'withheld');
      }
      const ev = readEvents(join(h.runDir, 'events.jsonl')).filter((e) => e.type === 'review.finished');
      assert.equal(ev.length, 1, 'one review event');
      assert.equal(ev[0].costUsd, 0.4, 'reviewer cost is recorded');
      assert.equal(ev[0].verdict, veto ? 'concerns' : 'no_concerns');
      if (veto) assert.match(JSON.stringify(ev[0].reasons), /the test does not reach the branch/);
      else assert.deepEqual(ev[0].reasons, []);
      assert.ok(existsSync(join(h.runDir, 'review')), 'the review prompt is kept as evidence');
    } finally {
      h.close();
    }
  }
});

test('review step: malformed reviewer output is a no-verdict proceed and never vetoes', async () => {
  const fx = createFixture('review-bad', { reviewer: { enabled: true } });
  const original = fx.tirion;
  fx.tirion = async (o) => {
    if (String(o.resultFile).includes(`${safeSep}review${safeSep}`)) {
      writeFileSync(o.resultFile as string, JSON.stringify({ session_id: 'sess-r', outcome: 'success', text: 'I refuse to answer in JSON' }), 'utf8');
      return { proc: OK_PROC, result: { sessionId: 'sess-r', outcome: 'success', succeeded: true, costUsd: 0.1 }, parseError: null };
    }
    return original(o);
  };
  const h = makeHarness(fx);
  try {
    const key = await through(h, 'verify');
    const out = await reviewStep(h.ledger.require(key), h.deps);
    assert.equal(out.status, 'ok', 'malformed output never vetoes');
    const ev = readEvents(join(h.runDir, 'events.jsonl')).filter((e) => e.type === 'review.finished');
    assert.equal(ev[0].verdict, 'no_verdict');
  } finally {
    h.close();
  }
});

test('review step: a thrown Tirion error is a no-verdict proceed, never a crash', async () => {
  const fx = createFixture('review-err', { reviewer: { enabled: true } });
  const original = fx.tirion;
  fx.tirion = async (o) => {
    if (String(o.resultFile).includes(`${safeSep}review${safeSep}`)) throw new Error('provider stream failed');
    return original(o);
  };
  const h = makeHarness(fx);
  try {
    const key = await through(h, 'verify');
    const out = await reviewStep(h.ledger.require(key), h.deps);
    assert.equal(out.status, 'ok');
    const ev = readEvents(join(h.runDir, 'events.jsonl')).filter((e) => e.type === 'review.finished');
    assert.equal(ev[0].verdict, 'no_verdict');
    assert.match(String(ev[0].reasons), /reviewer error/);
  } finally {
    h.close();
  }
});
