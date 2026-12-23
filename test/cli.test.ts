import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { DEFAULT_BUDGET_USD, DEFAULT_MAX_PRS, UsageError, USAGE, exitCodeFor, formatSummary, main, parseCli, sleepMs } from '../src/cli.ts';
import type { CliCommand } from '../src/cli.ts';
import { ConfigError, validateTarget } from '../src/config.ts';
import { Ledger } from '../src/ledger.ts';
import type { FetchFn } from '../src/notify.ts';
import { createPrOpener } from '../src/pr.ts';
import type { ProcResult, Run } from '../src/procs.ts';
import { SonarAuthError } from '../src/sonar.ts';
import { WATCH_DEFAULTS } from '../src/watch.ts';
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
  assert.match(t.out[0], /^run=\S+ \[REDACTED\] issue=AXKEY1 .*prsOpened=1 report=\S+$/);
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

// ---------------------------------------------------------------------------------------------
// parseCli: the supervisor commands
// ---------------------------------------------------------------------------------------------

test('parseCli: watch with defaults, every flag, environment caps and de-duplicated targets', () => {
  assert.deepEqual(parseCli(['watch', '--targets', 'a,b']), {
    kind: 'watch',
    targets: ['a', 'b'],
    intervalMinutes: WATCH_DEFAULTS.intervalMinutes,
    maxHours: WATCH_DEFAULTS.maxHours,
    budgetUsd: DEFAULT_BUDGET_USD,
    maxPrs: DEFAULT_MAX_PRS,
  });
  assert.deepEqual(
    parseCli(['watch', '--targets', 'a, b,a', '--interval-min', '0.5', '--max-hours', '2', '--budget-usd', '5', '--max-prs', '1', '--max-rounds', '4']),
    { kind: 'watch', targets: ['a', 'b'], intervalMinutes: 0.5, maxHours: 2, budgetUsd: 5, maxPrs: 1, maxRounds: 4 },
  );
  const fromEnv = parseCli(['watch', '--targets', 'a', '--max-rounds', ''], { VIGIL_MAX_PRS: '2', VIGIL_BUDGET_USD: '3' });
  assert.deepEqual(fromEnv, {
    kind: 'watch',
    targets: ['a'],
    intervalMinutes: WATCH_DEFAULTS.intervalMinutes,
    maxHours: WATCH_DEFAULTS.maxHours,
    budgetUsd: 3,
    maxPrs: 2,
  });
});

test('parseCli: babysit, merge and status', () => {
  assert.deepEqual(parseCli(['babysit']), { kind: 'babysit', maxPrs: DEFAULT_MAX_PRS, budgetUsd: DEFAULT_BUDGET_USD });
  assert.deepEqual(parseCli(['babysit', '--max-prs', '2', '--budget-usd', '4.5']), { kind: 'babysit', maxPrs: 2, budgetUsd: 4.5 });
  assert.deepEqual(parseCli(['babysit'], { VIGIL_MAX_PRS: '1', VIGIL_BUDGET_USD: '2' }), { kind: 'babysit', maxPrs: 1, budgetUsd: 2 });
  assert.deepEqual(parseCli(['merge']), { kind: 'merge' });
  assert.deepEqual(parseCli(['status']), { kind: 'status' });
});

test('parseCli: the new commands reject bad input, and every command rejects another command’s flags', () => {
  const bad: [string[], RegExp][] = [
    [['watch'], /--targets is required/],
    [['watch', '--targets', ''], /--targets is required/],
    [['watch', '--targets', 'a,,b'], /--targets may only contain/],
    [['watch', '--targets', 'a,../x'], /--targets may only contain/],
    [['watch', '--targets', 'a', '--target', 'b'], /--target is not valid for watch/],
    [['watch', '--targets', 'a', '--once'], /--once is not valid for watch/],
    [['watch', '--targets', 'a', '--interval-min', '0'], /interval-min must be a positive number/],
    [['watch', '--targets', 'a', '--max-hours', 'soon'], /max-hours must be a positive number/],
    [['watch', '--targets', 'a', '--max-prs', '1.5'], /max-prs must be a positive integer/],
    [['watch', '--targets', 'a', '--budget-usd=-2'], /budget-usd must be a positive number/],
    [['watch', '--targets', 'a', '--max-rounds', '0'], /max-rounds must be a positive integer/],
    [['watch', '--targets', 'a', '--max-rounds', '1.5'], /max-rounds must be a positive integer/],
    [['run', '--target', 'x', '--targets', 'a'], /--targets is not valid for run/],
    [['run', '--target', 'x', '--max-rounds', '1'], /--max-rounds is not valid for run/],
    [['run', '--target', 'x', '--interval-min', '1'], /--interval-min is not valid for run/],
    [['babysit', '--target', 'x'], /--target is not valid for babysit/],
    [['babysit', '--once'], /--once is not valid for babysit/],
    [['babysit', '--max-prs', '0'], /max-prs must be a positive integer/],
    [['merge', '--once'], /merge takes no flags/],
    [['merge', '--max-prs', '1'], /merge takes no flags/],
    [['status', '--target', 'x'], /status takes no flags/],
    [['status', 'extra'], /unexpected argument: extra/],
    [['toString'], /unknown command: toString/],
    [['watch', '--targets', 'a', '--bogus'], /bogus/],
  ];
  for (const [argv, re] of bad) assert.throws(() => parseCli(argv), (e) => e instanceof UsageError && re.test(e.message), argv.join(' '));
  for (const word of ['watch', 'babysit', 'merge', 'status', 'resume', '--targets', '--interval-min', '--max-hours', '--max-rounds']) {
    assert.ok(USAGE.includes(word), word);
  }
});

test('sleepMs resolves after the delay', async () => {
  assert.equal(await sleepMs(1), undefined);
});

// ---------------------------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------------------------

test('main status: read-only, needs no credentials, exit 0, output redacted', async () => {
  const fx = createFixture('test-cli-status-', {});
  fixtures.push(fx);
  const t = io();
  assert.equal(await main(['status'], { PATH: process.env.PATH }, t.io, { cwd: fx.cwd }), 0);
  assert.equal(t.out.length, 1);
  assert.match(t.out[0], /^Vigil status\nledger: none\n/);
  assert.deepEqual(t.err, []);
  assert.equal(existsSync(join(fx.cwd, 'runs')), false, 'status must not create anything');

  const redacted = io();
  assert.equal(await main(['status'], { PATH: process.env.PATH, DEMO_SECRET: 'Vigil status' }, redacted.io, { cwd: fx.cwd }), 0);
  assert.match(redacted.out[0], /^\[REDACTED\]\nledger: none\n/);

  const flags = io();
  assert.equal(await main(['status', '--once'], { PATH: process.env.PATH }, flags.io, { cwd: fx.cwd }), 2);
  assert.match(flags.err.join('\n'), /status takes no flags[\s\S]*usage:/);
});

// ---------------------------------------------------------------------------------------------
// report.html and notifications
// ---------------------------------------------------------------------------------------------

const HOOK = 'https://hooks.example.test/services/T0/B0/abcdefSECRETtoken';

function fakeFetch(reply: { ok: boolean; status: number } | Error = { ok: true, status: 204 }) {
  const calls: { url: string; body: string; redirect: string }[] = [];
  const fn: FetchFn = async (url, init) => {
    calls.push({ url, body: init.body, redirect: init.redirect });
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { calls, fn };
}

test('main run: report.html sits next to report.md and the summary line names it', async () => {
  const { fx, deps } = rig();
  const t = io();
  assert.equal(await main(['run', '--target', 'demo', '--once'], ENV, t.io, deps), 0);
  const runId = /^run=(\S+) /.exec(t.out[0])?.[1] ?? '';
  assert.notEqual(runId, '');
  assert.ok(existsSync(join(fx.cwd, 'runs', runId, 'report.md')));
  assert.ok(existsSync(join(fx.cwd, 'runs', runId, 'report.html')));
  assert.ok(t.out[0].endsWith(` report=runs/${runId}/report.html`), t.out[0]);
  // The empty-run line has no run and so no report.
  const none = io();
  assert.equal(await main(['resume'], ENV, none.io, { ...deps, cwd: join(fx.cwd, 'nowhere') }), 0);
  assert.equal(none.out[0], 'run=- outcome=nothing_to_resume spentUsd=0.00 prsOpened=0');
});

test('main run: with VIGIL_NOTIFY_URL one message is posted and the URL is never printed', async () => {
  const { deps } = rig();
  const f = fakeFetch();
  const t = io();
  assert.equal(await main(['run', '--target', 'demo', '--once'], { ...ENV, VIGIL_NOTIFY_URL: HOOK }, t.io, { ...deps, fetch: f.fn }), 0);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, HOOK);
  assert.equal(f.calls[0].redirect, 'error');
  const text = (JSON.parse(f.calls[0].body) as { text: string }).text;
  assert.match(text, /^Vigil run finished: 1 verified, 0 withheld, 0 failed\.\nPRs opened: 1\. Spend: \$0\.50 of \$20\.00\.\nReport: runs\/\S+\/report\.md$/);
  const printed = [...t.out, ...t.err].join('\n');
  assert.equal(printed.includes('abcdefSECRETtoken'), false);
  assert.equal(printed.includes(HOOK), false);
  assert.deepEqual(t.err, []);
});

test('main run: no VIGIL_NOTIFY_URL, no request', async () => {
  const { deps } = rig();
  const f = fakeFetch();
  const t = io();
  assert.equal(await main(['run', '--target', 'demo', '--once'], { ...ENV, VIGIL_NOTIFY_URL: '  ' }, t.io, { ...deps, fetch: f.fn }), 0);
  assert.equal(f.calls.length, 0);
});

test('main run: a failing webhook never fails the command and never leaks the URL', async () => {
  const replies: [{ ok: boolean; status: number } | Error, RegExp][] = [
    [new Error(`connect ECONNREFUSED ${HOOK}`), /notification not sent: network error: Error/],
    [{ ok: false, status: 500 }, /notification not sent: webhook responded with HTTP 500/],
  ];
  for (const [reply, re] of replies) {
    const { deps } = rig();
    const t = io();
    assert.equal(await main(['run', '--target', 'demo', '--once'], { ...ENV, VIGIL_NOTIFY_URL: HOOK }, t.io, { ...deps, fetch: fakeFetch(reply).fn }), 0);
    assert.equal(t.out.length, 1);
    assert.equal(t.err.length, 1);
    assert.match(t.err[0], re);
    assert.equal([...t.out, ...t.err].join('\n').includes('abcdefSECRETtoken'), false);
  }
  const { deps } = rig();
  const t = io();
  assert.equal(await main(['run', '--target', 'demo', '--once'], { ...ENV, VIGIL_NOTIFY_URL: 'http://insecure.example.test/x' }, t.io, { ...deps, fetch: fakeFetch().fn }), 0);
  assert.match(t.err[0], /webhook url must use https/);
  assert.equal(t.err.join('').includes('insecure.example.test'), false);
});

test('main: the webhook URL is redacted even inside an error message', async () => {
  const { deps } = rig();
  const t = io();
  const code = await main(['run', '--target', 'demo', '--once'], { ...ENV, VIGIL_NOTIFY_URL: HOOK }, t.io, {
    ...deps,
    loadTarget: () => {
      throw new Error(`cannot reach ${HOOK}`);
    },
  });
  assert.equal(code, 1);
  assert.deepEqual(t.err, ['vigil: Error: cannot reach [REDACTED]']);
});

test('main: the webhook URL is not handed to the work', async () => {
  const { deps } = rig();
  const seen: (string | undefined)[] = [];
  const spy = { ...deps, overrides: { ...deps.overrides, tirion: ((o: { env: Record<string, string | undefined> }) => (seen.push(o.env.VIGIL_NOTIFY_URL), deps.overrides.tirion?.(o as never))) as never } };
  const t = io();
  assert.equal(await main(['run', '--target', 'demo', '--once'], { ...ENV, VIGIL_NOTIFY_URL: HOOK }, t.io, { ...spy, fetch: fakeFetch().fn }), 0);
  assert.ok(seen.length > 0);
  assert.deepEqual([...new Set(seen)], [undefined]);
});

/** Kill the run after the fourth checkpoint, as the resume test does, so there is something to resume. */
async function interrupt(rg: ReturnType<typeof rig>): Promise<void> {
  const { fx, gh } = rg;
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
}

test('main resume: the finished run is notified too', async () => {
  const rg = rig();
  await interrupt(rg);
  const f = fakeFetch();
  const t = io();
  assert.equal(await main(['resume'], { ...ENV, VIGIL_NOTIFY_URL: HOOK }, t.io, { ...rg.deps, fetch: f.fn }), 0);
  assert.match(t.out[0], /outcome=pr_opened .* report=runs\/\S+\/report\.html$/);
  assert.equal(f.calls.length, 1);
  assert.match((JSON.parse(f.calls[0].body) as { text: string }).text, /^Vigil run finished: 1 verified/);

  // Nothing to resume: nothing happened, so nothing is sent.
  const again = fakeFetch();
  const t2 = io();
  assert.equal(await main(['resume'], { ...ENV, VIGIL_NOTIFY_URL: HOOK }, t2.io, { ...rg.deps, fetch: again.fn }), 0);
  assert.equal(again.calls.length, 0);
});

// ---------------------------------------------------------------------------------------------
// watch
// ---------------------------------------------------------------------------------------------

const lines = (file: string): Record<string, unknown>[] =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);

test('main watch: one round, a summary that counts each run once, the night log and heartbeat, exit 0', async () => {
  const { fx, gh, deps } = rig();
  const t = io();
  const code = await main(['watch', '--targets', 'demo', '--max-rounds', '1', '--interval-min', '1'], ENV, t.io, deps);
  assert.equal(code, 0);
  // runAll returned a PR run and an empty run, both carrying the run's running totals; the night counts them once.
  assert.deepEqual(t.out, ['watch stoppedBecause=rounds rounds=1 spentUsd=0.50 prsOpened=1', 'target=demo runs=1 failures=0 skipped=false']);
  assert.equal(t.err.join(''), '');
  assert.equal(gh.calls.filter((c) => c[2] === 'create').length, 1);
  assert.equal(fx.tirionCalls.length, 2);
  const dir = join(fx.cwd, 'runs', 'watch');
  assert.equal((JSON.parse(readFileSync(join(dir, 'heartbeat.json'), 'utf8')) as { status: string }).status, 'finished');
  assert.match(readFileSync(join(dir, 'night.log'), 'utf8'), /watch finished stoppedBecause=rounds/);
  assert.equal(lines(join(dir, 'night.jsonl')).at(-1)?.type, 'watch.finished');
});

test('main watch: the remaining caps go to each run, and the PR cap ends the night', async () => {
  const { deps } = rig();
  const t = io();
  assert.equal(await main(['watch', '--targets', 'demo', '--max-prs', '1', '--interval-min', '1'], ENV, t.io, deps), 0);
  assert.equal(t.out[0], 'watch stoppedBecause=pr_cap rounds=1 spentUsd=0.50 prsOpened=1');

  const b = rig();
  const t2 = io();
  assert.equal(await main(['watch', '--targets', 'demo', '--budget-usd', '0.2', '--max-rounds', '1'], ENV, t2.io, b.deps), 0);
  assert.match(t2.out[0], /^watch stoppedBecause=budget rounds=1 spentUsd=0\.25 /);
  assert.equal(b.fx.tirionCalls.length, 1, 'the budget cap reaches the run: it stops after the first Tirion call');
});

test('main watch: an interrupted run is resumed first, even for a target outside the list', async () => {
  const rg = rig();
  await interrupt(rg);
  const t = io();
  assert.equal(await main(['watch', '--targets', 'other', '--max-rounds', '1', '--interval-min', '1'], ENV, t.io, rg.deps), 0);
  assert.equal(t.out[0], 'watch stoppedBecause=rounds rounds=1 spentUsd=0.50 prsOpened=1');
  assert.equal(t.out[1], 'target=other runs=1 failures=0 skipped=false');
  assert.equal(rg.gh.calls.filter((c) => c[2] === 'create').length, 1);
  const events = lines(join(rg.fx.cwd, 'runs', 'watch', 'night.jsonl'));
  const resumed = events.find((e) => e.type === 'watch.resumed');
  assert.deepEqual(resumed?.outcomes, ['pr_opened']);
});

test('main watch: a target that fails is counted, not fatal; the night still exits 0', async () => {
  const { deps } = rig();
  const t = io();
  // A crash inside the run (here at the first checkpoint) escapes runAll; the watch must absorb it.
  const afterCheckpoint = (): void => {
    throw new Error('disk full');
  };
  const code = await main(['watch', '--targets', 'demo', '--max-rounds', '1', '--interval-min', '1'], ENV, t.io, { ...deps, overrides: { ...deps.overrides, afterCheckpoint } });
  assert.equal(code, 0);
  assert.match(t.out[0], /^watch stoppedBecause=rounds rounds=1 spentUsd=0\.00 prsOpened=0$/);
  assert.equal(t.out[1], 'target=demo runs=1 failures=1 skipped=false');
});

test('main watch: a target that does not load is a configuration error before the night starts', async () => {
  const { fx, deps } = rig();
  const t = io();
  const code = await main(['watch', '--targets', 'demo,nope'], ENV, t.io, {
    ...deps,
    loadTarget: (path) => {
      if (path.endsWith('nope.json')) throw new ConfigError(['no such target']);
      return fx.target;
    },
  });
  assert.equal(code, 2);
  assert.match(t.err.join('\n'), /no such target[\s\S]*usage:/);
  assert.equal(existsSync(join(fx.cwd, 'runs', 'watch')), false);
  assert.equal(fx.tirionCalls.length, 0);
});

test('main watch: the night is notified as a night run', async () => {
  const { deps } = rig();
  const f = fakeFetch();
  const t = io();
  assert.equal(await main(['watch', '--targets', 'demo', '--max-rounds', '1'], { ...ENV, VIGIL_NOTIFY_URL: HOOK }, t.io, { ...deps, fetch: f.fn }), 0);
  assert.equal(f.calls.length, 1);
  const text = (JSON.parse(f.calls[0].body) as { text: string }).text;
  assert.match(text, /^Vigil night run finished: 1 verified, 0 withheld, 0 failed\.\nPRs opened: 1\. Spend: \$0\.50 of \$20\.00\.\nReport: runs\/watch\/night\.log$/);
  assert.equal([...t.out, ...t.err].join('\n').includes('abcdefSECRETtoken'), false);
});

// ---------------------------------------------------------------------------------------------
// babysit and merge, around a ledger that already holds an open pull request
// ---------------------------------------------------------------------------------------------

mkdirSync(resolve('.work'), { recursive: true });
const root = mkdtempSync(resolve('.work', 'test-cli-pr-'));
after(() => rmSync(root, { recursive: true, force: true }));

const NOW = Date.parse('2026-12-17T23:00:00Z');
const HEAD = 'a'.repeat(40);
const MERGE_SHA = 'b'.repeat(40);
const PR_URL = 'https://github.com/o/demo/pull/7';
const OK_PROC: ProcResult = { exitCode: 0, signal: null, timedOut: false, stdout: '', stderr: '', truncated: false };

let dirs = 0;
function prWorld(extraTarget: Record<string, unknown> = {}, seed = true) {
  const cwd = join(root, `w${dirs++}`);
  mkdirSync(cwd, { recursive: true });
  const target = validateTarget({
    name: 'demo',
    cloneUrl: 'https://github.com/o/demo.git',
    baseBranch: 'main',
    testCommand: ['pytest'],
    singleTestCommand: ['pytest', '{testFile}'],
    baselineFailures: [],
    sonarProjectKey: 'o_demo',
    sourceGlobs: ['src/**/*.py'],
    testGlobs: ['tests/**/*.py'],
    ...extraTarget,
  });
  if (seed) {
    const ledger = Ledger.open({ dir: join(cwd, 'runs'), runId: 'run-0', budgetUsd: 20, maxPrs: 3, now: () => NOW });
    ledger.addCandidate({ issueKey: 'K1', target: 'demo', rule: 'python:S930', file: 'src/a.py', line: 3, message: 'm', severity: 'MAJOR', branch: 'vigil/demo/K1', worktree: '.work/demo/K1' });
    for (const s of ['scouted', 'worktree_ready', 'test_written', 'fix_ok', 'verified'] as const) ledger.transition('K1', s);
    ledger.recordPr('K1', { number: 7, url: PR_URL });
    ledger.addSpend(3);
    ledger.release();
    const receipt = { schema: 'vigil.receipt/1', issueKey: 'K1', target: 'demo', baseSha: 'd'.repeat(40), patchSha: HEAD, verdict: 'pass', checks: {} };
    mkdirSync(join(cwd, 'runs', 'run-0', 'receipts'), { recursive: true });
    writeFileSync(join(cwd, 'runs', 'run-0', 'receipts', 'K1.json'), JSON.stringify(receipt));
  }
  const pr: Record<string, unknown> = {
    state: 'OPEN',
    headRefOid: HEAD,
    mergeable: 'MERGEABLE',
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  };
  const calls: string[][] = [];
  const run: Run = async (o) => {
    calls.push([...o.command]);
    const [bin, sub, verb] = o.command;
    if (bin === 'gh' && sub === 'pr' && verb === 'view') return { ...OK_PROC, stdout: JSON.stringify(pr) };
    if (bin === 'gh' && sub === 'pr' && verb === 'merge') {
      Object.assign(pr, { state: 'MERGED', mergeCommit: { oid: MERGE_SHA }, mergedAt: '2026-12-17T23:30:00Z' });
      return { ...OK_PROC, stdout: 'Merged pull request' };
    }
    return { ...OK_PROC, exitCode: 1, stderr: 'unexpected call' };
  };
  const sonarState = { revision: HEAD as string | null, error: null as Error | null };
  const sonar = {
    getAnalysisRevision: async () => {
      if (sonarState.error) throw sonarState.error;
      return sonarState.revision;
    },
    getQualityGate: async () => ({ status: 'OK', failedConditions: [] }),
    getNewViolations: async () => 0,
    searchIssues: async () => [],
  };
  const deps = { cwd, loadTarget: () => target, overrides: { run, now: () => NOW, sonar } as unknown as Partial<WorkflowOptions> };
  const reopen = (): Ledger => Ledger.open({ dir: join(cwd, 'runs'), runId: 'run-0', budgetUsd: 20, maxPrs: 3 });
  return { cwd, deps, calls, pr, sonarState, reopen };
}

test('main babysit: a green pull request is observed, recorded and released, exit 0', async () => {
  const w = prWorld();
  const t = io();
  assert.equal(await main(['babysit'], ENV, t.io, w.deps), 0);
  assert.deepEqual(t.out, ['babysit observed=1 green=1 pending=0 repaired=0 gaveUp=0 spentUsd=0.00']);
  assert.deepEqual(t.err, []);
  const runs = readdirSync(join(w.cwd, 'runs')).filter((n) => n.endsWith('-babysit'));
  assert.deepEqual(runs, ['2026-12-17T23-00-00Z-babysit']);
  assert.ok(lines(join(w.cwd, 'runs', runs[0], 'events.jsonl')).length > 0);
  // A second call in the same clock second gets its own run directory.
  const again = io();
  assert.equal(await main(['babysit', '--max-prs', '1', '--budget-usd', '5'], ENV, again.io, w.deps), 0);
  assert.equal(readdirSync(join(w.cwd, 'runs')).filter((n) => n.includes('-babysit')).length, 2);
  // The lock is gone and the entry carries the babysitter's record, still `pr_opened`.
  const ledger = Ledger.open({ dir: join(w.cwd, 'runs'), runId: 'x', budgetUsd: 1, maxPrs: 1 });
  assert.equal(ledger.require('K1').babysit?.status, 'green');
  assert.equal(ledger.require('K1').state, 'pr_opened');
  ledger.release();
});

test('main babysit: a pending Sonar analysis is left alone', async () => {
  const w = prWorld();
  w.sonarState.revision = null;
  const t = io();
  assert.equal(await main(['babysit'], ENV, t.io, w.deps), 0);
  assert.match(t.out[0], /observed=1 green=0 pending=1/);
});

test('main babysit: nothing to follow means no lock, no run directory, exit 0', async () => {
  const w = prWorld({}, false);
  const t = io();
  assert.equal(await main(['babysit'], ENV, t.io, w.deps), 0);
  assert.deepEqual(t.out, ['babysit observed=0 green=0 pending=0 repaired=0 gaveUp=0 spentUsd=0.00']);
  assert.equal(existsSync(join(w.cwd, 'runs')), false);
  // A ledger without any open pull request is the same.
  const ledger = Ledger.open({ dir: join(w.cwd, 'runs'), runId: 'r', budgetUsd: 1, maxPrs: 1 });
  ledger.addCandidate({ issueKey: 'C1', target: 'demo', rule: 'r', file: 'f', line: 1, message: 'm', severity: 'MAJOR', branch: 'b', worktree: 'w' });
  ledger.release();
  const t2 = io();
  assert.equal(await main(['babysit'], ENV, t2.io, w.deps), 0);
  assert.match(t2.out[0], /observed=0/);
  assert.deepEqual(readdirSync(join(w.cwd, 'runs')).filter((n) => n !== 'ledger.json' && !n.startsWith('ledger.json.')), []);
});

test('main babysit: rejected Sonar credentials exit 1 and the ledger lock is released', async () => {
  const w = prWorld();
  w.sonarState.error = new SonarAuthError(401);
  const t = io();
  assert.equal(await main(['babysit'], ENV, t.io, w.deps), 1);
  assert.deepEqual(t.err, ['vigil: SonarAuthError: Sonar rejected the credentials (HTTP 401)']);
  w.reopen().release();
});

test('main babysit: the end of a call is notified', async () => {
  const w = prWorld();
  const f = fakeFetch();
  const t = io();
  assert.equal(await main(['babysit', '--budget-usd', '7'], { ...ENV, VIGIL_NOTIFY_URL: HOOK }, t.io, { ...w.deps, fetch: f.fn }), 0);
  assert.equal(f.calls.length, 1);
  assert.match((JSON.parse(f.calls[0].body) as { text: string }).text, /Spend: \$0\.00 of \$7\.00\./);
  assert.equal([...t.out, ...t.err].join('\n').includes('abcdefSECRETtoken'), false);
});

test('main merge: refuses by itself unless the target sets autoMerge', async () => {
  const w = prWorld();
  const t = io();
  assert.equal(await main(['merge'], ENV, t.io, w.deps), 0);
  assert.deepEqual(t.out, ['merge target=demo checked=1 merged=0 refused=auto_merge_disabled:1']);
  assert.equal(w.calls.filter((c) => c[2] === 'merge').length, 0);
  const ledger = w.reopen();
  assert.equal(ledger.require('K1').merge, undefined);
  assert.equal(ledger.run.spentUsd, 3, 'the run counters are left alone');
  ledger.release();
});

test('main merge: with autoMerge true a verified, green pull request is merged', async () => {
  const w = prWorld({ autoMerge: true });
  const t = io();
  assert.equal(await main(['merge'], ENV, t.io, w.deps), 0);
  assert.deepEqual(t.out, ['merge target=demo checked=1 merged=1']);
  assert.deepEqual(w.calls.filter((c) => c[2] === 'merge'), [['gh', 'pr', 'merge', PR_URL, '--merge', '--match-head-commit', HEAD]]);
  const ledger = w.reopen();
  assert.equal(ledger.require('K1').merge?.sha, MERGE_SHA);
  assert.equal(ledger.require('K1').state, 'pr_opened');
  assert.equal(ledger.run.id, 'run-0');
  ledger.release();
  assert.ok(lines(join(w.cwd, 'runs', 'run-0', 'events.jsonl')).some((e) => e.type === 'merge.done'));
  // Running it again finds the pull request merged already and merges nothing more.
  const t2 = io();
  assert.equal(await main(['merge'], ENV, t2.io, w.deps), 0);
  assert.equal(w.calls.filter((c) => c[2] === 'merge').length, 1);
});

test('main merge: a Sonar mismatch is a refusal, not an error', async () => {
  const w = prWorld({ autoMerge: true });
  w.sonarState.revision = 'c'.repeat(40);
  const t = io();
  assert.equal(await main(['merge'], ENV, t.io, w.deps), 0);
  assert.deepEqual(t.out, ['merge target=demo checked=1 merged=0 refused=sonar_revision_mismatch:1']);
});

test('main merge: nothing to merge, and a ledger whose run id is not a plain name', async () => {
  const none = prWorld({}, false);
  const t = io();
  assert.equal(await main(['merge'], ENV, t.io, none.deps), 0);
  assert.deepEqual(t.out, ['merge checked=0 merged=0']);
  assert.equal(existsSync(join(none.cwd, 'runs')), false);

  const w = prWorld({}, false);
  mkdirSync(join(w.cwd, 'runs'), { recursive: true });
  const entry = { issueKey: 'K1', target: 'demo', state: 'pr_opened' };
  writeFileSync(join(w.cwd, 'runs', 'ledger.json'), JSON.stringify({ version: 1, run: { id: '..', budgetUsd: 1, spentUsd: 0, prsOpened: 0, maxPrs: 1 }, entries: { K1: entry } }));
  const bad = io();
  assert.equal(await main(['merge'], ENV, bad.io, w.deps), 1);
  assert.deepEqual(bad.err, ['vigil: Error: the ledger run id is not a plain name']);
});

test('main babysit and merge: a missing target file is a configuration error', async () => {
  for (const command of ['babysit', 'merge']) {
    const w = prWorld();
    const t = io();
    const code = await main([command], ENV, t.io, {
      ...w.deps,
      loadTarget: () => {
        throw new ConfigError(['no such target']);
      },
    });
    assert.equal(code, 2, command);
    assert.match(t.err.join('\n'), /no such target[\s\S]*usage:/);
    assert.deepEqual(readdirSync(join(w.cwd, 'runs')).filter((n) => n.includes('-babysit')), []);
  }
});

test('dashboard: writes docs/index.html from runs/ and reports the path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vigil-dash-'));
  try {
    mkdirSync(join(dir, 'runs'), { recursive: true });
    writeFileSync(join(dir, 'runs', 'ledger.json'), JSON.stringify({ version: 1, run: {}, entries: {} }));
    const lines: string[] = [];
    const code = await main(['dashboard'], {}, { out: (l) => lines.push(l), err: (l) => lines.push(l) }, { cwd: dir });
    assert.equal(code, 0);
    assert.match(lines.join('\n'), /dashboard written to/);
    assert.ok(existsSync(join(dir, 'docs', 'index.html')), 'default output path');
    const html = readFileSync(join(dir, 'docs', 'index.html'), 'utf8');
    assert.ok(!html.includes('<script'), 'no scripts in the dashboard');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dashboard: --out chooses the file and a stray flag is a usage error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vigil-dash-'));
  try {
    const bad = await main(['dashboard', '--max-prs', '2'], {}, { out: () => {}, err: () => {} }, { cwd: dir });
    assert.equal(bad, 2);
    const lines: string[] = [];
    const code = await main(['dashboard', '--out', join(dir, 'd.html')], {}, { out: (l) => lines.push(l), err: (l) => lines.push(l) }, { cwd: dir });
    assert.equal(code, 0);
    assert.ok(existsSync(join(dir, 'd.html')), 'custom output path');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
