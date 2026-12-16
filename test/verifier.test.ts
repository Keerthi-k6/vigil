import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CLASSIFICATION, validateTarget } from '../src/config.ts';
import type { ProcResult } from '../src/procs.ts';
import type { SonarIssue } from '../src/sonar.ts';
import {
  CHECK_NAMES,
  FORBIDDEN_GLOBS,
  buildReceipt,
  checkDiffScope,
  classifyRun,
  completeChecks,
  computeVerdict,
  diffBaseline,
  evaluateSonar,
  evaluateSuite,
  evaluateTestFailsOnBase,
  evaluateTestPassesOnPatch,
  excerptOf,
  expandCommand,
  firstFailedCheck,
  isIssueResolved,
  oneLineDiff,
  parseFailures,
  runVerification,
} from '../src/verifier.ts';
import type { Check, CheckName, NameStatusEntry, ReceiptInput, SonarEvidence, VerifyContext } from '../src/verifier.ts';

const res = (extra: Partial<ProcResult> = {}): ProcResult => ({
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout: '',
  stderr: '',
  truncated: false,
  ...extra,
});

const ASSERT_OUT = 'tests/test_x.py:7: in test_x\nE   AssertionError: expected 1, got 2\nFAILED tests/test_x.py::test_x - AssertionError\n';
const assertionFail = (extra: Partial<ProcResult> = {}) => res({ exitCode: 1, stdout: ASSERT_OUT, ...extra });

test('classifyRun: pass, assertion failure, crash, timeout and collection errors', () => {
  assert.equal(classifyRun(res()), 'pass');
  assert.equal(classifyRun(assertionFail()), 'assertion-failure');
  assert.equal(classifyRun(res({ timedOut: true, exitCode: null, signal: 'SIGKILL' })), 'timeout');
  assert.equal(classifyRun(res({ exitCode: null, signal: 'SIGSEGV' })), 'crash');
  assert.equal(classifyRun(res({ exitCode: null })), 'crash');
  assert.equal(classifyRun(res({ exitCode: 1, stderr: 'Traceback...\nKeyError: x' })), 'crash', 'exit 1 without an assertion signature');
  for (const code of [2, 3, 4, 5]) assert.equal(classifyRun(assertionFail({ exitCode: code })), 'crash', `exit ${code}`);
});

test('classifyRun: a mention of ImportError in a failing test is still an assertion failure', () => {
  const out = `${ASSERT_OUT}E   ImportError: expected because fapws is not installed\n`;
  assert.equal(classifyRun(res({ exitCode: 1, stdout: out })), 'assertion-failure');
  assert.equal(classifyRun(res({ exitCode: 1, stdout: 'ImportError: cannot import name x\n' })), 'crash');
});

test('classifyRun: pytest collection problems win over assertion text', () => {
  for (const text of [
    'ERROR collecting tests/test_x.py',
    '!!! Interrupted: 1 error during collection !!!',
    'Interrupted: 2 errors',
  ]) {
    assert.equal(classifyRun(res({ exitCode: 1, stdout: `${ASSERT_OUT}${text}\n` })), 'collection-error', text);
    assert.equal(classifyRun(res({ exitCode: 2, stderr: text })), 'collection-error', text);
  }
});

test('classifyRun honours per-target patterns and exit codes', () => {
  const cls = { ...DEFAULT_CLASSIFICATION, assertionPatterns: ['^not ok'], assertionExitCodes: [7], collectionErrorPatterns: ['^cannot load'] };
  assert.equal(classifyRun(res({ exitCode: 7, stdout: 'not ok 1 - x' }), cls), 'assertion-failure');
  assert.equal(classifyRun(res({ exitCode: 1, stdout: 'not ok 1 - x' }), cls), 'crash');
  assert.equal(classifyRun(res({ exitCode: 7, stdout: 'cannot load module' }), cls), 'collection-error');
});

test('excerptOf prefers the assertion line, falls back to the first line, and is capped', () => {
  assert.equal(excerptOf(ASSERT_OUT), 'E   AssertionError: expected 1, got 2');
  assert.equal(excerptOf('\n\nsomething odd\nmore'), 'something odd');
  assert.equal(excerptOf(''), '');
  assert.equal(excerptOf(`E   AssertionError: ${'x'.repeat(500)}`).length, 300);
});

test('parseFailures collects sorted unique failing ids', () => {
  const out = 'FAILED tests/b.py::t2 - AssertionError\nFAILED tests/a.py::t1\nERROR tests/c.py::t3 - boom\nFAILED tests/a.py::t1\nPASSED x\n';
  assert.deepEqual(parseFailures(out), ['tests/a.py::t1', 'tests/b.py::t2', 'tests/c.py::t3']);
  assert.deepEqual(parseFailures('all good'), []);
});

test('diffBaseline reports new and fixed failures, ignoring duplicates', () => {
  assert.deepEqual(diffBaseline(['a', 'b', 'b'], ['b', 'c', 'c']), { baseline: 2, patched: 2, newFailures: ['c'], fixed: ['a'] });
  assert.deepEqual(diffBaseline([], []), { baseline: 0, patched: 0, newFailures: [], fixed: [] });
  assert.deepEqual(diffBaseline(['a'], ['a']).newFailures, []);
});

const entry = (status: string, path: string, oldPath?: string): NameStatusEntry => (oldPath ? { status, path, oldPath } : { status, path });
const scopeInput = (entries: NameStatusEntry[]) => ({ entries, testGlobs: ['tests/**/*.py'], scopedSourceGlobs: ['src/pkg/a.py', 'src/pkg/*.py'] });

test('checkDiffScope accepts a test plus a scoped source change', () => {
  const r = checkDiffScope(scopeInput([entry('A', 'tests/test_new.py'), entry('M', 'src/pkg/a.py')]));
  assert.equal(r.ok, true);
  assert.deepEqual(r.files, ['src/pkg/a.py', 'tests/test_new.py']);
  assert.deepEqual(r.violations, []);
});

test('checkDiffScope rejects out-of-scope, forbidden, deleted and renamed paths', () => {
  const r = checkDiffScope(
    scopeInput([
      entry('M', 'src/other/z.py'),
      entry('M', 'package.json'),
      entry('M', '.github/workflows/ci.yml'),
      entry('M', 'uv.lock'),
      entry('D', 'tests/test_old.py'),
      entry('R', 'tests/test_moved.py', 'tests/test_before.py'),
      entry('R', 'src/pkg/b.py', 'docs/b.md'),
    ]),
  );
  assert.equal(r.ok, false);
  const reasons = Object.fromEntries(r.violations.map((v) => [`${v.path}`, v.reason]));
  assert.equal(reasons['src/other/z.py'], 'outside_scope');
  assert.equal(reasons['package.json'], 'forbidden_path');
  assert.equal(reasons['.github/workflows/ci.yml'], 'forbidden_path');
  assert.equal(reasons['uv.lock'], 'forbidden_path');
  assert.equal(reasons['tests/test_old.py'], 'deleted');
  assert.equal(reasons['tests/test_before.py'], 'renamed');
  assert.equal(reasons['docs/b.md'], 'renamed_from_outside_scope');
  assert.deepEqual(r.violations, [...r.violations].sort((a, b) => a.path.localeCompare(b.path) || a.reason.localeCompare(b.reason)));
});

test('checkDiffScope: an empty diff is not ok, custom forbidden globs apply', () => {
  assert.equal(checkDiffScope(scopeInput([])).ok, false);
  const r = checkDiffScope({ ...scopeInput([entry('M', 'tests/gen.py')]), forbiddenGlobs: ['tests/gen.py'] });
  assert.equal(r.ok, false);
  assert.equal(r.violations[0].reason, 'forbidden_path');
  assert.ok(FORBIDDEN_GLOBS.includes('sonar-project.properties'));
});

const issue = (rule: string, file: string): SonarIssue => ({ key: 'k', rule, severity: 'MAJOR', type: 'BUG', status: 'OPEN', file, line: 1, message: 'm' });
const original = { rule: 'python:S1', file: 'src/pkg/a.py' };
const goodEvidence = (extra: Partial<SonarEvidence> = {}): SonarEvidence => ({
  analysisRevision: 'patch1',
  qualityGate: 'OK',
  issues: [],
  newViolations: 0,
  ...extra,
});

test('isIssueResolved matches on rule and file', () => {
  assert.equal(isIssueResolved([], original), true);
  assert.equal(isIssueResolved([issue('python:S2', 'src/pkg/a.py'), issue('python:S1', 'src/pkg/b.py')], original), true);
  assert.equal(isIssueResolved([issue('python:S1', 'src/pkg/a.py')], original), false);
});

test('evaluateSonar: resolved, still open, new issues, wrong revision, bad gate, no result', () => {
  assert.deepEqual(evaluateSonar(goodEvidence(), 'patch1', original), {
    ok: true,
    analysisRevision: 'patch1',
    issueResolved: true,
    newIssues: 0,
    qualityGate: 'OK',
  });
  const still = evaluateSonar(goodEvidence({ issues: [issue('python:S1', 'src/pkg/a.py')] }), 'patch1', original);
  assert.equal(still.ok, false);
  assert.equal(still.issueResolved, false);
  assert.equal(evaluateSonar(goodEvidence({ newViolations: 2 }), 'patch1', original).ok, false);
  assert.equal(evaluateSonar(goodEvidence({ newViolations: null }), 'patch1', original).ok, false);
  assert.equal(evaluateSonar(goodEvidence({ qualityGate: 'ERROR' }), 'patch1', original).ok, false);
  const wrong = evaluateSonar(goodEvidence({ analysisRevision: 'other' }), 'patch1', original);
  assert.equal(wrong.ok, false);
  assert.equal(wrong.reason, 'revision_mismatch');
  assert.equal(evaluateSonar(goodEvidence({ analysisRevision: null }), 'patch1', original).reason, 'revision_mismatch');
  assert.deepEqual(evaluateSonar(null, 'patch1', original), { ok: false, reason: 'no_sonar_result' });
});

test('evaluateTestFailsOnBase: assertion, flaky, crash, timeout, collection error and no runs', () => {
  const ok = evaluateTestFailsOnBase([assertionFail(), assertionFail()]);
  assert.deepEqual(ok, { ok: true, exitCode: 1, kind: 'assertion', excerpt: 'E   AssertionError: expected 1, got 2' });
  const flaky = evaluateTestFailsOnBase([assertionFail(), res()]);
  assert.equal(flaky.ok, false);
  assert.equal(flaky.kind, 'flaky');
  assert.equal(evaluateTestFailsOnBase([res(), res()]).kind, 'pass');
  assert.equal(evaluateTestFailsOnBase([res({ exitCode: 1, stderr: 'KeyError' })]).kind, 'crash');
  assert.equal(evaluateTestFailsOnBase([res({ timedOut: true, exitCode: null })]).kind, 'timeout');
  const coll = evaluateTestFailsOnBase([res({ exitCode: 2, stdout: 'ERROR collecting x' })]);
  assert.equal(coll.kind, 'collection-error');
  assert.equal(coll.ok, false);
  assert.deepEqual(evaluateTestFailsOnBase([]), { ok: false, reason: 'no_run' });
});

test('evaluateTestPassesOnPatch needs a clean exit 0', () => {
  assert.deepEqual(evaluateTestPassesOnPatch(res()), { ok: true, exitCode: 0 });
  assert.equal(evaluateTestPassesOnPatch(assertionFail()).ok, false);
  assert.equal(evaluateTestPassesOnPatch(res({ timedOut: true })).ok, false);
  assert.equal(evaluateTestPassesOnPatch(res({ signal: 'SIGKILL', exitCode: null })).ok, false);
});

test('evaluateSuite: pass, baseline-only failures, new failures, incomplete suites', () => {
  assert.deepEqual(evaluateSuite(res(), ['t::old']), { ok: true, baseline: 1, patched: 0, newFailures: [] });
  const baselineOnly = evaluateSuite(res({ exitCode: 1, stdout: 'FAILED t::old - AssertionError\n' }), ['t::old']);
  assert.equal(baselineOnly.ok, true);
  assert.equal(baselineOnly.patched, 1);
  const regression = evaluateSuite(res({ exitCode: 1, stdout: 'FAILED t::old - AssertionError\nFAILED t::new - AssertionError\n' }), ['t::old']);
  assert.equal(regression.ok, false);
  assert.deepEqual(regression.newFailures, ['t::new']);
  assert.equal(evaluateSuite(res({ timedOut: true, exitCode: null }), []).reason, 'timeout');
  const collection = evaluateSuite(res({ exitCode: 2, stdout: 'ERROR collecting tests/x.py\n' }), []);
  assert.equal(collection.ok, false);
  assert.equal(collection.reason, 'collection-error');
  const mystery = evaluateSuite(res({ exitCode: 1, stderr: 'segfault-ish' }), []);
  assert.equal(mystery.ok, false);
  assert.equal(mystery.reason, 'unparseable_failure');
});

test('completeChecks fills missing checks with ok:false and computeVerdict requires all', () => {
  const allOk = Object.fromEntries(CHECK_NAMES.map((n) => [n, { ok: true }])) as Record<CheckName, Check>;
  assert.equal(computeVerdict(allOk), 'pass');
  assert.equal(firstFailedCheck(allOk), null);

  const partial = completeChecks({ testFailsOnBase: { ok: true } });
  assert.deepEqual(Object.keys(partial), [...CHECK_NAMES]);
  assert.deepEqual(partial.sonar, { ok: false, missing: true });
  assert.equal(computeVerdict(partial), 'fail');
  assert.equal(firstFailedCheck(partial), 'testPassesOnPatch');

  assert.equal(computeVerdict({ ...allOk, diffScope: { ok: true, missing: true } }), 'fail', 'a missing marker overrides ok');
  assert.equal(computeVerdict({ ...allOk, sonar: { ok: 'yes' as unknown as boolean } }), 'fail', 'ok must be exactly true');
  assert.equal(firstFailedCheck({ ...allOk, suiteNoNewFailures: { ok: false } }), 'suiteNoNewFailures');
});

const receiptInput = (over: Partial<ReceiptInput> = {}): ReceiptInput => ({
  issueKey: 'AX1',
  target: 'libtmux',
  baseSha: 'base1',
  patchSha: 'patch1',
  checks: Object.fromEntries(CHECK_NAMES.map((n) => [n, { ok: true }])) as Record<CheckName, Check>,
  oneLineDiff: '- a  + b',
  failingOutput: 'f',
  passingOutput: 'p',
  totalSec: 12,
  costUsd: 1.2,
  createdAt: '2026-12-17T22:00:00.000Z',
  ...over,
});

test('buildReceipt follows the vigil.receipt/1 schema', () => {
  const r = buildReceipt(receiptInput());
  assert.equal(r.schema, 'vigil.receipt/1');
  assert.equal(r.verdict, 'pass');
  assert.deepEqual(r.timings, { totalSec: 12 });
  assert.deepEqual(Object.keys(r).sort(), [
    'baseSha',
    'checks',
    'costUsd',
    'createdAt',
    'failingOutput',
    'issueKey',
    'oneLineDiff',
    'passingOutput',
    'patchSha',
    'schema',
    'target',
    'timings',
    'verdict',
  ]);
});

test('buildReceipt is deterministic and its verdict ignores timestamps', () => {
  const a = JSON.stringify(buildReceipt(receiptInput()));
  assert.equal(a, JSON.stringify(buildReceipt(receiptInput())));
  const later = buildReceipt(receiptInput({ createdAt: '2030-01-01T00:00:00.000Z' }));
  assert.equal(later.verdict, 'pass');
  assert.notEqual(JSON.stringify(later), a);
  const withMissing = buildReceipt(receiptInput({ checks: { testFailsOnBase: { ok: true } } }));
  assert.equal(withMissing.verdict, 'fail');
  assert.deepEqual(withMissing.checks.sonar, { ok: false, missing: true });
});

test('oneLineDiff collapses a unified diff and truncates', () => {
  const diff = '--- a/x.py\n+++ b/x.py\n@@ -1 +1 @@\n-    if a > b:\n+    if a >= b:\n context\n';
  assert.equal(oneLineDiff(diff), '- if a > b:  + if a >= b:');
  assert.equal(oneLineDiff(''), '');
  const long = oneLineDiff(`-${'a'.repeat(300)}\n+b`);
  assert.equal(long.length, 200);
  assert.ok(long.endsWith('…'));
});

test('expandCommand substitutes known placeholders only', () => {
  assert.deepEqual(expandCommand(['pytest', '{testFile}', '--x={unknown}', 'plain'], { testFile: 't/a.py' }), ['pytest', 't/a.py', '--x={unknown}', 'plain']);
});

// ---- runner ---------------------------------------------------------------------------------

const target = validateTarget({
  name: 'libtmux',
  cloneUrl: 'https://example.invalid/x.git',
  baseBranch: 'master',
  testCommand: ['pytest', '-x'],
  singleTestCommand: ['pytest', '{testFile}', '-q'],
  baselineFailures: ['tests/old.py::t'],
  sonarProjectKey: 'org_libtmux',
  sourceGlobs: ['src/**/*.py'],
  testGlobs: ['tests/**/*.py'],
});

function makeContext(script: ProcResult[], over: Partial<VerifyContext> = {}) {
  const calls: { cwd: string; command: string[]; timeoutSec: number }[] = [];
  const queue = [...script];
  let clock = 1_000_000;
  const ctx: VerifyContext = {
    target,
    issueKey: 'AX1',
    original,
    baseSha: 'base1',
    patchSha: 'patch1',
    baseDir: '/work/base',
    patchDir: '/work/patch',
    testFile: 'tests/test_x.py',
    scopedSourceGlobs: ['src/pkg/a.py', 'src/pkg/*.py'],
    costUsd: 1.5,
    sourceDiff: '-    if a > b:\n+    if a >= b:\n',
    runCommand: async (cwd, command, timeoutSec) => {
      calls.push({ cwd, command, timeoutSec });
      const next = queue.shift();
      assert.ok(next, 'unexpected extra command');
      return next;
    },
    diffEntries: async () => [entry('A', 'tests/test_x.py'), entry('M', 'src/pkg/a.py')],
    sonarEvidence: async () => goodEvidence(),
    now: () => (clock += 2000),
    ...over,
  };
  return { ctx, calls };
}

const happyScript = (): ProcResult[] => [assertionFail(), assertionFail(), res({ stdout: '1 passed' }), res({ stdout: '99 passed' })];

test('runVerification passes when every check passes, in the documented order', async () => {
  const { ctx, calls } = makeContext(happyScript());
  const r = await runVerification(ctx);
  assert.equal(r.verdict, 'pass');
  assert.deepEqual(
    calls.map((c) => [c.cwd, c.command.join(' ')]),
    [
      ['/work/base', 'pytest tests/test_x.py -q'],
      ['/work/base', 'pytest tests/test_x.py -q'],
      ['/work/patch', 'pytest tests/test_x.py -q'],
      ['/work/patch', 'pytest -x'],
    ],
  );
  assert.ok(calls.every((c) => c.timeoutSec === 300));
  assert.equal(r.checks.testFailsOnBase.kind, 'assertion');
  assert.equal(r.checks.suiteNoNewFailures.ok, true);
  assert.deepEqual(r.checks.diffScope.files, ['src/pkg/a.py', 'tests/test_x.py']);
  assert.equal(r.oneLineDiff, '- if a > b:  + if a >= b:');
  assert.match(r.failingOutput, /AssertionError/);
  assert.equal(r.passingOutput, '1 passed');
  assert.equal(r.costUsd, 1.5);
  assert.ok(r.timings.totalSec >= 0);
  assert.match(r.createdAt, /^\d{4}-\d\d-\d\dT/);
});

test('runVerification is deterministic for equal inputs', async () => {
  const a = await runVerification(makeContext(happyScript()).ctx);
  const b = await runVerification(makeContext(happyScript()).ctx);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test('a test that passes on base stops verification and marks later checks missing', async () => {
  const { ctx, calls } = makeContext([res(), res()]);
  const r = await runVerification(ctx);
  assert.equal(r.verdict, 'fail');
  assert.equal(r.checks.testFailsOnBase.ok, false);
  assert.deepEqual(r.checks.testPassesOnPatch, { ok: false, missing: true });
  assert.deepEqual(r.checks.sonar, { ok: false, missing: true });
  assert.equal(calls.length, 2);
});

test('a flaky base failure is reported as flaky', async () => {
  const r = await runVerification(makeContext([assertionFail(), res()]).ctx);
  assert.equal(r.checks.testFailsOnBase.kind, 'flaky');
  assert.equal(r.verdict, 'fail');
});

test('the patch failing its own test stops before the suite', async () => {
  const { ctx, calls } = makeContext([assertionFail(), assertionFail(), assertionFail()]);
  const r = await runVerification(ctx);
  assert.equal(r.checks.testPassesOnPatch.ok, false);
  assert.deepEqual(r.checks.suiteNoNewFailures, { ok: false, missing: true });
  assert.equal(calls.length, 3);
});

test('a regression in the suite stops before diff scope and Sonar', async () => {
  const suite = res({ exitCode: 1, stdout: 'FAILED tests/other.py::t - AssertionError\n' });
  const { ctx } = makeContext([assertionFail(), assertionFail(), res(), suite], {
    diffEntries: async () => assert.fail('diff must not be read'),
    sonarEvidence: async () => assert.fail('sonar must not be called'),
  });
  const r = await runVerification(ctx);
  assert.deepEqual(r.checks.suiteNoNewFailures.newFailures, ['tests/other.py::t']);
  assert.deepEqual(r.checks.diffScope, { ok: false, missing: true });
  assert.equal(r.verdict, 'fail');
});

test('a diff outside the scope fails before Sonar is consulted', async () => {
  const { ctx } = makeContext(happyScript(), {
    diffEntries: async () => [entry('M', 'tests/test_x.py'), entry('M', 'pyproject.toml')],
    sonarEvidence: async () => assert.fail('sonar must not be called'),
  });
  const r = await runVerification(ctx);
  assert.equal(r.checks.diffScope.ok, false);
  assert.deepEqual(r.checks.diffScope.violations, [{ path: 'pyproject.toml', reason: 'forbidden_path' }]);
  assert.deepEqual(r.checks.sonar, { ok: false, missing: true });
});

test('a Sonar failure becomes a failed check carrying only the error name', async () => {
  const boom = new Error('token tok-123 rejected');
  boom.name = 'SonarAuthError';
  const { ctx } = makeContext(happyScript(), {
    sonarEvidence: async () => {
      throw boom;
    },
  });
  const r = await runVerification(ctx);
  assert.deepEqual(r.checks.sonar, { ok: false, reason: 'sonar_error', error: 'SonarAuthError' });
  assert.equal(r.verdict, 'fail');
  assert.ok(!JSON.stringify(r).includes('tok-123'));
});

test('a Sonar result that still shows the issue fails the receipt', async () => {
  const { ctx } = makeContext(happyScript(), { sonarEvidence: async () => goodEvidence({ issues: [issue('python:S1', 'src/pkg/a.py')] }) });
  const r = await runVerification(ctx);
  assert.equal(r.checks.sonar.issueResolved, false);
  assert.equal(r.verdict, 'fail');
});
