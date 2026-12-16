import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateTarget } from '../src/config.ts';
import { DEFAULT_RULE_ALLOWLIST } from '../src/rules.ts';
import {
  allowlistFor,
  branchFor,
  compareIssues,
  entryFromIssue,
  isEligible,
  isSafeKey,
  pickFinding,
  rankCandidates,
  worktreeFor,
} from '../src/scout.ts';
import type { SonarIssue } from '../src/sonar.ts';

const target = validateTarget({
  name: 'demo',
  cloneUrl: 'x',
  baseBranch: 'main',
  testCommand: ['t'],
  singleTestCommand: ['t', '{testFile}'],
  baselineFailures: [],
  sonarProjectKey: 'p',
  sourceGlobs: ['src/**/*.py'],
  testGlobs: ['tests/**/*.py'],
});

const issue = (over: Partial<SonarIssue> = {}): SonarIssue => ({
  key: 'K1',
  rule: 'python:S930',
  severity: 'MAJOR',
  type: 'BUG',
  status: 'OPEN',
  file: 'src/a.py',
  line: 1,
  message: 'm',
  ...over,
});

const none = { target, isAttempted: () => false };

test('default allowlist holds correctness rules only and a target can replace it', () => {
  for (const r of ['python:S930', 'python:S905', 'python:S1763', 'javascript:S3403', 'typescript:S2871']) {
    assert.ok(DEFAULT_RULE_ALLOWLIST.includes(r), r);
  }
  assert.equal(allowlistFor(target), DEFAULT_RULE_ALLOWLIST);
  const custom = validateTarget({ ...target, ruleAllowlist: ['python:S1'] });
  assert.deepEqual(allowlistFor(custom), ['python:S1']);
});

test('eligibility: type, status, rule allowlist, source globs, attempted, safe key', () => {
  assert.equal(isEligible(issue(), none), true);
  assert.equal(isEligible(issue({ type: 'CODE_SMELL' }), none), false);
  assert.equal(isEligible(issue({ type: 'VULNERABILITY' }), none), true);
  assert.equal(isEligible(issue({ status: 'RESOLVED' }), none), false);
  assert.equal(isEligible(issue({ status: 'CONFIRMED' }), none), true);
  assert.equal(isEligible(issue({ rule: 'python:S100' }), none), false);
  assert.equal(isEligible(issue({ file: 'docs/a.py' }), none), false);
  assert.equal(isEligible(issue({ file: 'tests/test_a.py' }), none), false);
  assert.equal(isEligible(issue(), { target, isAttempted: (k) => k === 'K1' }), false);
  assert.equal(isEligible(issue({ key: '../evil' }), none), false);
});

test('ranking is by severity, then issue key, whatever the input order', () => {
  const issues = [
    issue({ key: 'B', severity: 'MINOR' }),
    issue({ key: 'D', severity: 'CRITICAL' }),
    issue({ key: 'C', severity: 'CRITICAL' }),
    issue({ key: 'A', severity: 'BLOCKER' }),
    issue({ key: 'E', severity: 'WEIRD' }),
    issue({ key: 'F', severity: 'MAJOR', rule: 'python:S100' }),
  ];
  const expected = ['A', 'C', 'D', 'B', 'E'];
  assert.deepEqual(rankCandidates(issues, none).map((i) => i.key), expected);
  assert.deepEqual(rankCandidates([...issues].reverse(), none).map((i) => i.key), expected);
  assert.ok(compareIssues(issue({ key: 'A' }), issue({ key: 'B' })) < 0);
  assert.equal(compareIssues(issue(), issue()), 0);
});

test('pickFinding returns the best candidate that is not already taken, or null', async () => {
  const issues = [issue({ key: 'A', severity: 'BLOCKER' }), issue({ key: 'B', severity: 'MAJOR' })];
  assert.equal((await pickFinding(issues, none))?.key, 'A');
  const taken = await pickFinding(issues, { ...none, isTaken: async (i) => i.key === 'A' });
  assert.equal(taken?.key, 'B');
  assert.equal(await pickFinding(issues, { ...none, isTaken: async () => true }), null);
  assert.equal(await pickFinding([], none), null);
  assert.equal(await pickFinding(issues, { target, isAttempted: () => true }), null);
});

test('entries get deterministic branch and worktree names and unsafe keys are refused', () => {
  assert.equal(branchFor('demo', 'K1'), 'vigil/demo/K1');
  assert.equal(worktreeFor('demo', 'K1'), '.work/demo/K1');
  assert.equal(isSafeKey('AX-y_9'), true);
  assert.equal(isSafeKey(''), false);
  assert.equal(isSafeKey('a/b'), false);
  const e = entryFromIssue(issue(), target);
  assert.deepEqual(e, {
    issueKey: 'K1',
    target: 'demo',
    rule: 'python:S930',
    file: 'src/a.py',
    line: 1,
    message: 'm',
    severity: 'MAJOR',
    branch: 'vigil/demo/K1',
    worktree: '.work/demo/K1',
  });
  assert.throws(() => entryFromIssue(issue({ key: 'a b' }), target), /unexpected characters/);
});
