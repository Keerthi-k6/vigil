import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { after, test } from 'node:test';
import { DEFAULT_BUDGET_USD, DEFAULT_MAX_PRS, UsageError, USAGE, exitCodeFor, formatSummary, main, parseCli } from '../src/cli.ts';
import type { CliCommand } from '../src/cli.ts';
import { createPrOpener } from '../src/pr.ts';
import type { RunSummary, WorkflowOptions } from '../src/workflow.ts';
import { runOnce } from '../src/workflow.ts';
import { createFixture, fakeGh, workflowOptions } from './fixtures/pipeline.ts';
import type { Fixture } from './fixtures/pipeline.ts';

const fixtures: Fixture[] = [];
after(() => {
  for (const f of fixtures) rmSync(f.root, { recursive: true, force: true });
});

const ENV = { SONAR_ORG: 'org', SONAR_TOKEN: 'tok-abcdefgh', PATH: process.env.PATH };

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}

function rig() {
  const fx = createFixture('test-cli-', {});
  fixtures.push(fx);
  const gh = fakeGh(fx);
  const openPr = createPrOpener({ target: fx.target, cwd: fx.cwd, run: gh.run, fork: 'o/demo' });
  // Everything except the caps, which the CLI flags must control.
  const { budgetUsd: _b, maxPrs: _m, cwd: _c, target: _t, env: _e, ...overrides } = workflowOptions(fx, { run: gh.run, openPr });
  const deps = { cwd: fx.cwd, overrides: overrides as Partial<WorkflowOptions>, loadTarget: () => fx.target };
  return { fx, gh, deps };
}

test('parseCli: run with flags, environment defaults, and flags beating the environment', () => {
  assert.deepEqual(parseCli(['run', '--target', 'libtmux']), {
    kind: 'run',
    target: 'libtmux',
    maxPrs: DEFAULT_MAX_PRS,
    budgetUsd: DEFAULT_BUDGET_USD,
    once: false,
  });
  assert.deepEqual(parseCli(['run', '--target', 'bottle', '--max-prs', '2', '--budget-usd', '7.5', '--once']), {
    kind: 'run',
    target: 'bottle',
    maxPrs: 2,
    budgetUsd: 7.5,
    once: true,
  });
  const fromEnv = parseCli(['run', '--target', 'x'], { VIGIL_MAX_PRS: '1', VIGIL_BUDGET_USD: '3' }) as Extract<CliCommand, { kind: 'run' }>;
  assert.equal(fromEnv.maxPrs, 1);
  assert.equal(fromEnv.budgetUsd, 3);
  const flagWins = parseCli(['run', '--target', 'x', '--max-prs', '2'], { VIGIL_MAX_PRS: '1', VIGIL_BUDGET_USD: '' }) as Extract<CliCommand, { kind: 'run' }>;
  assert.equal(flagWins.maxPrs, 2);
  assert.equal(flagWins.budgetUsd, DEFAULT_BUDGET_USD);
  assert.deepEqual(parseCli(['resume']), { kind: 'resume' });
});

test('parseCli rejects bad input with a UsageError', () => {
  const bad: [string[], RegExp][] = [
    [[], /missing command/],
    [['launch'], /unknown command: launch/],
    [['run'], /--target is required/],
    [['run', '--target', '../x'], /--target may only contain/],
    [['run', '--target', 'x', '--max-prs', '0'], /max-prs must be a positive integer/],
    [['run', '--target', 'x', '--max-prs', '1.5'], /max-prs must be a positive integer/],
    [['run', '--target', 'x', '--max-prs', 'abc'], /max-prs must be a positive integer/],
    [['run', '--target', 'x', '--budget-usd=-1'], /budget-usd must be a positive number/],
    [['run', '--target', 'x', '--bogus'], /bogus/],
    [['run', '--target', 'x', 'extra'], /unexpected argument: extra/],
    [['resume', '--once'], /resume takes no flags/],
    [['run', '--target'], /target/],
  ];
  for (const [argv, re] of bad) assert.throws(() => parseCli(argv), (e) => e instanceof UsageError && re.test(e.message), argv.join(' '));
  assert.throws(() => parseCli(['run', '--target', 'x'], { VIGIL_BUDGET_USD: 'lots' }), /budget-usd/);
});

test('formatSummary and exitCodeFor', () => {
  const base: RunSummary = { runId: 'r', outcome: 'pr_opened', spentUsd: 1.234, prsOpened: 1 };
  assert.equal(formatSummary({ ...base, issueKey: 'K', reason: 'x' }), 'run=r outcome=pr_opened issue=K reason=x spentUsd=1.23 prsOpened=1');
  assert.equal(formatSummary({ ...base, runId: '' }), 'run=- outcome=pr_opened spentUsd=1.23 prsOpened=1');
  const of = (...o: RunSummary['outcome'][]): 0 | 1 => exitCodeFor(o.map((outcome) => ({ ...base, outcome })));
  assert.equal(of('pr_opened', 'no_candidate', 'cap_reached', 'skipped', 'verified', 'halted'), 0);
  assert.equal(of('pr_opened', 'withheld'), 1);
  assert.equal(of('failed'), 1);
  assert.equal(of(), 0);
});

test('main: usage and configuration errors exit 2 and print the usage', async () => {
  for (const [argv, env] of [
    [[], ENV],
    [['run'], ENV],
    [['run', '--target', 'x'], { PATH: process.env.PATH }],
    [['run', '--target', 'no-such-target'], ENV],
  ] as const) {
    const t = io();
    assert.equal(await main(argv, env, t.io, { cwd: process.cwd() }), 2, argv.join(' '));
    assert.match(t.err.join('\n'), /usage:/);
    assert.deepEqual(t.out, []);
  }
  assert.match(USAGE, /resume/);
});

test('main run --once: a PR is opened, the summary is printed, exit 0', async () => {
  const { fx, gh, deps } = rig();
  const t = io();
  const code = await main(['run', '--target', 'demo', '--once'], ENV, t.io, deps);
  assert.equal(code, 0);
  assert.equal(t.out.length, 1);
  assert.match(t.out[0], /outcome=pr_opened issue=AXKEY1 .*prsOpened=1/);
  assert.equal(gh.calls.filter((c) => c[2] === 'create').length, 1);
  assert.equal(t.err.join(''), '');
  assert.equal(t.out.join('').includes(ENV.SONAR_TOKEN), false);
  assert.equal(fx.tirionCalls.length, 2);
});

test('main run: without --once it keeps going and stops at --max-prs', async () => {
  const { fx, deps } = rig();
  fx.issues = [fx.issues[0], { ...fx.issues[0], key: 'AXKEY2' }];
  const t = io();
  assert.equal(await main(['run', '--target', 'demo', '--max-prs', '1'], ENV, t.io, deps), 0);
  assert.deepEqual(t.out.map((l) => /outcome=(\w+)/.exec(l)?.[1]), ['pr_opened', 'cap_reached']);
});

test('main run: --budget-usd is enforced, and a withheld finding exits 1', async () => {
  const a = rig();
  const t = io();
  assert.equal(await main(['run', '--target', 'demo', '--once', '--budget-usd', '0.2'], ENV, t.io, a.deps), 0);
  assert.match(t.out[0], /outcome=skipped .*reason=budget/);

  const b = rig();
  b.fx.script.test = ['passing'];
  const t2 = io();
  assert.equal(await main(['run', '--target', 'demo', '--once'], ENV, t2.io, b.deps), 1);
  assert.match(t2.out[0], /outcome=withheld .*reason=no_failing_test/);
});

test('main: an unexpected error exits 1 with a one-line message and no stack', async () => {
  const { deps } = rig();
  const t = io();
  const code = await main(['run', '--target', 'demo', '--once'], ENV, t.io, {
    ...deps,
    loadTarget: () => {
      throw new TypeError('boom');
    },
  });
  assert.equal(code, 1);
  assert.deepEqual(t.err, ['vigil: TypeError: boom']);
});

test('main: a target name that is not a plain name never reaches the loader', async () => {
  const { deps } = rig();
  let loaded = 0;
  const spy = { ...deps, loadTarget: () => (loaded++, deps.loadTarget()) };
  const t = io();
  assert.equal(await main(['run', '--target', '..', '--once'], ENV, t.io, spy), 2);
  assert.equal(await main(['run', '--target', '.hidden', '--once'], ENV, t.io, spy), 2);
  assert.equal(loaded, 0);
  assert.match(t.err.join('\n'), /usage:/);
});

test('main: a token inside an error message is redacted before it is printed', async () => {
  const { deps } = rig();
  const secret = 'sekrit-value-123456';
  const env = { ...ENV, OPENROUTER_API_KEY: secret, SONAR_TOKEN: 'tok-abcdefgh' };
  const t = io();
  const code = await main(['run', '--target', 'demo', '--once'], env, t.io, {
    ...deps,
    loadTarget: () => {
      throw new Error(`request failed for ${secret} and ${env.SONAR_TOKEN}`);
    },
  });
  assert.equal(code, 1);
  assert.deepEqual(t.err, ['vigil: Error: request failed for [REDACTED] and [REDACTED]']);
});

test('main: a token inside a summary line is redacted before it is printed', async () => {
  const { deps } = rig();
  // A summary carries no credentials by itself, so make a fragment of it look like one.
  const env = { ...ENV, DEMO_SECRET: 'outcome=pr_opened' };
  const t = io();
  assert.equal(await main(['run', '--target', 'demo', '--once'], env, t.io, deps), 0);
  assert.equal(t.out.length, 1);
  assert.match(t.out[0], /^run=\S+ \[REDACTED\] issue=AXKEY1 .*prsOpened=1$/);
  assert.equal(t.out[0].includes('outcome=pr_opened'), false);
});

test('main resume: nothing to resume exits 0; an interrupted run is finished', async () => {
  const { fx, gh, deps } = rig();
  const none = io();
  assert.equal(await main(['resume'], ENV, none.io, deps), 0);
  assert.match(none.out[0], /outcome=nothing_to_resume/);

  let n = 0;
  await assert.rejects(
    () =>
      runOnce({
        ...workflowOptions(fx, { run: gh.run, openPr: createPrOpener({ target: fx.target, cwd: fx.cwd, run: gh.run, fork: 'o/demo' }) }),
        afterCheckpoint: () => {
          if (++n === 4) throw new Error('kill -9');
        },
      }),
    /kill -9/,
  );
  const t = io();
  assert.equal(await main(['resume'], ENV, t.io, deps), 0);
  assert.match(t.out[0], /outcome=pr_opened/);
  assert.equal(gh.calls.filter((c) => c[2] === 'create').length, 1);
  assert.equal(fx.tirionCalls.length, 2);
});

test('the real entry point exits 2 on a usage error', () => {
  const r = spawnSync(process.execPath, ['src/cli.ts', 'bogus'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown command: bogus/);
});
