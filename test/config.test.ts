import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ConfigError,
  assertNoSecrets,
  globToRegExp,
  loadEnv,
  loadTarget,
  matchesAnyGlob,
  matchesGlob,
  redact,
  redactDeep,
  resolveTargetPath,
  validateTarget,
} from '../src/config.ts';
import { resolve } from 'node:path';

const valid = {
  name: 'libtmux',
  cloneUrl: 'https://example.invalid/libtmux.git',
  baseBranch: 'master',
  testCommand: ['pytest'],
  singleTestCommand: ['pytest', '{testFile}'],
  baselineFailures: [],
  sonarProjectKey: 'org_libtmux',
  sourceGlobs: ['src/**/*.py'],
  testGlobs: ['tests/**/*.py'],
};

function problemsOf(raw: unknown): string[] {
  try {
    validateTarget(raw);
  } catch (e) {
    assert.ok(e instanceof ConfigError);
    return e.problems;
  }
  return [];
}

test('shipped libtmux target validates and matches the architecture doc', () => {
  const t = loadTarget(new URL('../targets/libtmux.json', import.meta.url).pathname);
  // The fork's default branch was renamed master -> main (Sonar PR analyses use base "main").
  assert.equal(t.baseBranch, 'main');
  assert.equal(t.sonarProjectKey, 'keerthi-k6_libtmux');
  assert.deepEqual(t.limits, { testTimeoutSec: 300, tirionTimeoutSec: 900, maxFixRounds: 3 });
});

test('shipped bottle target carries the contribution settings', () => {
  const t = loadTarget(new URL('../targets/bottle.json', import.meta.url).pathname);
  assert.equal(t.name, 'bottle');
  assert.equal(t.baseBranch, 'main');
  assert.equal(t.sonarProjectKey, 'keerthi-k6_bottle');
  assert.deepEqual(t.sourceGlobs, ['bottle.py']);
  assert.deepEqual(t.testGlobs, ['test/**/*.py']);
  assert.equal(t.contribution.titlePrefix, '[AI] ');
  assert.deepEqual(t.contribution.commitTrailers, ['ai-generated-with: Tirion (orchestrated by Vigil on Omega)']);
  assert.ok(t.singleTestCommand.includes('{testFile}'));
});

test('autoMerge is optional, defaults to absent (never merge) and must be a boolean', () => {
  assert.equal(validateTarget(valid).autoMerge, undefined);
  assert.equal(validateTarget({ ...valid, autoMerge: true }).autoMerge, true);
  assert.equal(validateTarget({ ...valid, autoMerge: false }).autoMerge, false);
  for (const bad of ['true', 1, 0, null, [], {}]) {
    assert.deepEqual(problemsOf({ ...valid, autoMerge: bad }), ['autoMerge must be a boolean']);
  }
});

test('shipped targets do not opt in to automatic merging', () => {
  for (const name of ['libtmux', 'bottle']) {
    assert.notEqual(loadTarget(new URL(`../targets/${name}.json`, import.meta.url).pathname).autoMerge, true);
  }
});

test('contribution defaults to empty and is validated', () => {
  assert.deepEqual(validateTarget(valid).contribution, { titlePrefix: '', commitTrailers: [] });
  assert.deepEqual(validateTarget({ ...valid, contribution: { titlePrefix: '[x] ' } }).contribution, { titlePrefix: '[x] ', commitTrailers: [] });
  assert.ok(problemsOf({ ...valid, contribution: 'x' }).includes('contribution must be an object'));
  assert.ok(problemsOf({ ...valid, contribution: { titlePrefix: 3 } }).some((p) => p.includes('titlePrefix')));
  assert.ok(problemsOf({ ...valid, contribution: { commitTrailers: ['a\nb'] } }).some((p) => p.includes('commitTrailers')));
  assert.ok(problemsOf({ ...valid, contribution: { commitTrailers: [''] } }).some((p) => p.includes('commitTrailers')));
  assert.ok(problemsOf({ ...valid, contribution: { commitTrailers: 'x' } }).some((p) => p.includes('commitTrailers')));
});

test('defaults are filled in for limits and classification', () => {
  const t = validateTarget(valid);
  assert.equal(t.limits.maxFixRounds, 3);
  assert.deepEqual(t.classification.assertionExitCodes, [1]);
});

test('overrides for limits and classification are honoured', () => {
  const t = validateTarget({
    ...valid,
    limits: { maxFixRounds: 2 },
    classification: { assertionPatterns: ['boom'], assertionExitCodes: [1, 2], failureLinePattern: '^X (\\S+)' },
  });
  assert.equal(t.limits.maxFixRounds, 2);
  assert.equal(t.limits.testTimeoutSec, 300);
  assert.deepEqual(t.classification.assertionPatterns, ['boom']);
  assert.deepEqual(t.classification.assertionExitCodes, [1, 2]);
});

test('every problem is reported at once', () => {
  const problems = problemsOf({ ...valid, name: '', testCommand: [], sourceGlobs: 'x', baselineFailures: [1] });
  assert.equal(problems.length, 4);
  assert.ok(problems.some((p) => p.startsWith('name')));
  assert.ok(problems.some((p) => p.startsWith('testCommand')));
});

test('non-object input is rejected', () => {
  assert.deepEqual(problemsOf(null), ['target must be a JSON object']);
  assert.deepEqual(problemsOf([]), ['target must be a JSON object']);
});

test('single test command needs the placeholder and the name must be path safe', () => {
  assert.ok(problemsOf({ ...valid, singleTestCommand: ['pytest'] }).some((p) => p.includes('{testFile}')));
  assert.ok(problemsOf({ ...valid, name: '../evil' }).some((p) => p.includes('name may only')));
});

test('limits and classification shape errors', () => {
  assert.ok(problemsOf({ ...valid, limits: 5 }).includes('limits must be an object'));
  assert.ok(problemsOf({ ...valid, limits: { maxFixRounds: 0 } }).some((p) => p.includes('limits.maxFixRounds')));
  assert.ok(problemsOf({ ...valid, classification: 'x' }).includes('classification must be an object'));
  const bad = problemsOf({
    ...valid,
    classification: {
      assertionPatterns: 'x',
      collectionErrorPatterns: ['('],
      assertionExitCodes: ['1'],
      failureLinePattern: '',
    },
  });
  assert.ok(bad.some((p) => p.includes('assertionPatterns')));
  assert.ok(bad.some((p) => p.includes('assertionExitCodes')));
  assert.ok(bad.some((p) => p.includes('failureLinePattern')));
  assert.ok(bad.some((p) => p.includes('not a valid regular expression')));
});

test('resolveTargetPath rejects names that could leave the targets directory', () => {
  const dir = resolve('some', 'targets');
  for (const name of ['', '.', '..', '../x', 'a/b', 'a\\b', '.hidden', 'a..b', '/etc/passwd', resolve('x'), 'C:\\x', 'x\0y']) {
    assert.throws(() => resolveTargetPath(dir, name), ConfigError, JSON.stringify(name));
  }
});

test('resolveTargetPath maps valid names to <targetsDir>/<name>.json', () => {
  const dir = resolve('some', 'targets');
  assert.equal(resolveTargetPath(dir, 'libtmux'), resolve(dir, 'libtmux.json'));
  assert.equal(resolveTargetPath(dir, 'my_target-2'), resolve(dir, 'my_target-2.json'));
  assert.equal(resolveTargetPath(dir, 'v1.2'), resolve(dir, 'v1.2.json'));
  assert.equal(resolveTargetPath('some/../some/targets', 'bottle'), resolve(dir, 'bottle.json'));
});

test('loadTarget wraps read and parse errors', () => {
  assert.throws(() => loadTarget('nope.json', () => '{not json'), ConfigError);
  assert.throws(
    () =>
      loadTarget('nope.json', () => {
        throw new Error('ENOENT');
      }),
    /cannot read nope.json/,
  );
  assert.equal(loadTarget('x.json', () => JSON.stringify(valid)).name, 'libtmux');
});

test('loadEnv checks presence and never echoes values', () => {
  assert.deepEqual(loadEnv({ SONAR_ORG: ' org ', SONAR_TOKEN: 'tok-123' }), { sonarOrg: 'org', sonarToken: 'tok-123' });
  try {
    loadEnv({ SONAR_ORG: 'org', SONAR_TOKEN: '  ' });
    assert.fail('should throw');
  } catch (e) {
    assert.ok(e instanceof ConfigError);
    assert.deepEqual(e.problems, ['SONAR_TOKEN is not set']);
  }
  assert.throws(() => loadEnv({}), (e: ConfigError) => e.problems.length === 2);
});

test('redact and redactDeep replace secret values everywhere', () => {
  const secrets = ['s3cr3t-token', undefined, 'ab'];
  assert.equal(redact('x s3cr3t-token y s3cr3t-token', secrets), 'x [REDACTED] y [REDACTED]');
  assert.equal(redact('ab stays', secrets), 'ab stays', 'too-short secrets are ignored');
  const out = redactDeep({ a: 's3cr3t-token', 's3cr3t-token': [1, 's3cr3t-token', { b: 's3cr3t-token' }], n: null }, secrets);
  assert.deepEqual(out, { a: '[REDACTED]', '[REDACTED]': [1, '[REDACTED]', { b: '[REDACTED]' }], n: null });
});

test('assertNoSecrets aborts without leaking the value', () => {
  assert.doesNotThrow(() => assertNoSecrets('clean', ['s3cr3t-token']));
  assert.throws(
    () => assertNoSecrets('has s3cr3t-token inside', ['s3cr3t-token']),
    (e: Error) => !e.message.includes('s3cr3t-token'),
  );
});

test('globs: **, *, ? and escaping', () => {
  assert.ok(matchesGlob('src/libtmux/a.py', 'src/libtmux/**/*.py'));
  assert.ok(matchesGlob('src/libtmux/x/y/a.py', 'src/libtmux/**/*.py'));
  assert.ok(!matchesGlob('src/libtmux/a.pyc', 'src/libtmux/**/*.py'));
  assert.ok(!matchesGlob('src/other/a.py', 'src/libtmux/**/*.py'));
  assert.ok(matchesGlob('a/b/c', 'a/**'));
  assert.ok(matchesGlob('x.lock', '*.lock'));
  assert.ok(!matchesGlob('d/x.lock', '*.lock'));
  assert.ok(matchesGlob('ab.txt', 'a?.txt'));
  assert.ok(!matchesGlob('a/.txt', 'a?.txt'));
  assert.ok(matchesGlob('a+b(1).py', 'a+b(1).py'));
  assert.ok(!matchesGlob('aXb(1).py', 'a.b(1).py'));
  assert.ok(globToRegExp('**/uv.lock').test('uv.lock'));
  assert.ok(matchesAnyGlob('tests/t.py', ['src/**', 'tests/**/*.py']));
  assert.ok(!matchesAnyGlob('x', []));
});

test('ruleAllowlist is optional and validated', () => {
  assert.equal(validateTarget(valid).ruleAllowlist, undefined);
  assert.deepEqual(validateTarget({ ...valid, ruleAllowlist: ['python:S930'] }).ruleAllowlist, ['python:S930']);
  assert.ok(problemsOf({ ...valid, ruleAllowlist: [] }).some((p) => p.includes('ruleAllowlist')));
  assert.ok(problemsOf({ ...valid, ruleAllowlist: [' '] }).some((p) => p.includes('ruleAllowlist')));
  assert.ok(problemsOf({ ...valid, ruleAllowlist: 'x' }).some((p) => p.includes('ruleAllowlist')));
});
