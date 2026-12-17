import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { DEFAULT_ATOMIC_OPS } from '../src/ledger.ts';
import type { AtomicOps } from '../src/ledger.ts';
import { watch } from '../src/watch.ts';
import type { TargetCaps, WatchOptions, WatchSummary } from '../src/watch.ts';
import type { Outcome, RunSummary } from '../src/workflow.ts';

mkdirSync(resolve('.work'), { recursive: true });
const root = mkdtempSync(resolve('.work', 'test-watch-'));
after(() => rmSync(root, { recursive: true, force: true }));

const START = Date.parse('2026-12-17T22:00:00Z');
const MIN = 60_000;
const HOUR = 3_600_000;

function sum(outcome: Outcome, spentUsd = 0, prsOpened = 0, reason?: string): RunSummary {
  return { runId: 'run', outcome, spentUsd, prsOpened, ...(reason ? { reason } : {}) };
}

interface Rig {
  cwd: string;
  now: number;
  sleeps: number[];
  calls: { target: string; caps: TargetCaps }[];
  resumed: number;
  onSleep?: () => void;
  stopFile: string;
  touchStop(): void;
  run(extra?: Partial<WatchOptions>): Promise<WatchSummary>;
  files(name: 'night.log' | 'night.jsonl' | 'heartbeat.json'): string;
  lines(): string[];
  events(): Record<string, unknown>[];
}

type Handler = (target: string, caps: TargetCaps, call: number, h: Rig) => RunSummary[];

/** A watch run against fakes: the clock only moves when `sleep` (or a handler) moves it. */
function rig(handler: Handler = () => [sum('withheld')], resume: () => Promise<RunSummary[]> = async () => []): Rig {
  const cwd = mkdtempSync(join(root, 'case-'));
  const h: Rig = {
    cwd,
    now: START,
    sleeps: [],
    calls: [],
    resumed: 0,
    stopFile: join(cwd, 'runs', 'watch', 'STOP'),
    touchStop() {
      mkdirSync(dirname(h.stopFile), { recursive: true });
      writeFileSync(h.stopFile, '');
    },
    run(extra = {}) {
      return watch({
        cwd,
        targets: ['bottle'],
        now: () => h.now,
        sleep: async (ms) => {
          h.sleeps.push(ms);
          h.now += ms;
          h.onSleep?.();
        },
        runTarget: async (target, caps) => {
          h.calls.push({ target, caps });
          return handler(target, caps, h.calls.length, h);
        },
        resumeInterrupted: async () => {
          h.resumed += 1;
          return resume();
        },
        ...extra,
      });
    },
    files: (name) => readFileSync(join(cwd, 'runs', 'watch', name), 'utf8'),
    lines: () => h.files('night.log').trimEnd().split('\n'),
    events: () =>
      h
        .files('night.jsonl')
        .trimEnd()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>),
  };
  return h;
}

const types = (h: Rig): unknown[] => h.events().map((e) => e.type);

// ---------------------------------------------------------------------------------------------
// Stop reasons
// ---------------------------------------------------------------------------------------------

test('time: stops when maxHours has elapsed and never sleeps past the deadline', async () => {
  const h = rig();
  const r = await h.run({ maxHours: 1, intervalMinutes: 25 });
  assert.equal(r.stoppedBecause, 'time');
  assert.equal(r.rounds, 3);
  assert.deepEqual(h.sleeps, [25 * MIN, 25 * MIN, 10 * MIN]);
  assert.equal(h.calls.length, 3);
});

test('time: elapsing during a target call stops the round before the next target', async () => {
  const h = rig((target, _caps, _n, rg) => {
    if (target === 'a') rg.now += 2 * HOUR;
    return [sum('withheld')];
  });
  const r = await h.run({ targets: ['a', 'b'], maxHours: 1 });
  assert.equal(r.stoppedBecause, 'time');
  assert.deepEqual(h.calls.map((c) => c.target), ['a']);
  assert.equal(h.sleeps.length, 0);
});

test('time: maxHours 0 stops before anything starts, resume included', async () => {
  const h = rig();
  const r = await h.run({ maxHours: 0 });
  assert.equal(r.stoppedBecause, 'time');
  assert.equal(r.rounds, 0);
  assert.equal(h.resumed, 0);
  assert.equal(h.calls.length, 0);
});

test('budget: the remaining budget, not the total, is passed to each call', async () => {
  const h = rig(() => [sum('withheld', 2)]);
  const r = await h.run({ budgetUsd: 5 });
  assert.equal(r.stoppedBecause, 'budget');
  assert.deepEqual(
    h.calls.map((c) => c.caps),
    [
      { budgetUsd: 5, maxPrs: 3 },
      { budgetUsd: 3, maxPrs: 3 },
      { budgetUsd: 1, maxPrs: 3 },
    ],
  );
  assert.equal(r.spentUsd, 6);
  assert.equal(r.rounds, 3);
  assert.equal(h.sleeps.length, 2, 'no sleep once the budget is gone');
});

test('budget: remaining amounts are not polluted by float noise', async () => {
  const spend = [0.1, 0.2, 0.1];
  const h = rig((_t, _c, n) => [sum('withheld', spend[n - 1])]);
  await h.run({ budgetUsd: 1, maxRounds: 3 });
  assert.deepEqual(h.calls.map((c) => c.caps.budgetUsd), [1, 0.9, 0.7]);
});

test('budget: a budget that is spent mid-round keeps the later targets from starting', async () => {
  const h = rig(() => [sum('withheld', 10)]);
  const r = await h.run({ targets: ['a', 'b'], budgetUsd: 10 });
  assert.equal(r.stoppedBecause, 'budget');
  assert.deepEqual(h.calls.map((c) => c.target), ['a']);
});

test('pr_cap: the remaining PR allowance is passed and the cap stops the night', async () => {
  const h = rig(() => [sum('pr_opened', 1, 1)]);
  const r = await h.run({ maxPrs: 2 });
  assert.equal(r.stoppedBecause, 'pr_cap');
  assert.deepEqual(h.calls.map((c) => c.caps.maxPrs), [2, 1]);
  assert.equal(r.prsOpened, 2);
  assert.equal(r.spentUsd, 2);
});

test('pr_cap: reached mid-round, the next target never starts', async () => {
  const h = rig(() => [sum('pr_opened', 0, 2)]);
  const r = await h.run({ targets: ['a', 'b'], maxPrs: 2 });
  assert.equal(r.stoppedBecause, 'pr_cap');
  assert.deepEqual(h.calls.map((c) => c.target), ['a']);
});

test('rounds: maxRounds ends the night without a trailing sleep', async () => {
  const h = rig();
  const r = await h.run({ maxRounds: 2 });
  assert.equal(r.stoppedBecause, 'rounds');
  assert.equal(r.rounds, 2);
  assert.equal(h.sleeps.length, 1);
});

test('rounds: maxRounds 0 starts nothing', async () => {
  const h = rig();
  const r = await h.run({ maxRounds: 0 });
  assert.equal(r.stoppedBecause, 'rounds');
  assert.equal(r.rounds, 0);
  assert.equal(h.calls.length, 0);
  assert.equal(h.resumed, 0);
});

test('stop_file: a STOP file present at the start prevents resume and every target', async () => {
  const h = rig();
  h.touchStop();
  const r = await h.run();
  assert.equal(r.stoppedBecause, 'stop_file');
  assert.equal(r.rounds, 0);
  assert.equal(h.resumed, 0);
  assert.equal(h.calls.length, 0);
});

test('stop_file: checked before every target', async () => {
  const h = rig((target, _caps, _n, rg) => {
    if (target === 'a') rg.touchStop();
    return [sum('withheld')];
  });
  const r = await h.run({ targets: ['a', 'b', 'c'] });
  assert.equal(r.stoppedBecause, 'stop_file');
  assert.deepEqual(h.calls.map((c) => c.target), ['a']);
});

test('stop_file: checked before sleeping, so a STOP created by the last target skips the sleep', async () => {
  const h = rig((_t, _c, _n, rg) => {
    rg.touchStop();
    return [sum('withheld')];
  });
  const r = await h.run();
  assert.equal(r.stoppedBecause, 'stop_file');
  assert.equal(r.rounds, 1);
  assert.equal(h.sleeps.length, 0);
});

test('stop_file: created while sleeping, it stops the night before the next round starts a target', async () => {
  const h = rig();
  h.onSleep = () => h.touchStop();
  const r = await h.run();
  assert.equal(r.stoppedBecause, 'stop_file');
  assert.equal(r.rounds, 1);
  assert.equal(h.calls.length, 1);
  assert.equal(h.sleeps.length, 1);
});

test('no_targets: an empty target list ends the night after the resume step', async () => {
  const h = rig();
  const r = await h.run({ targets: [] });
  assert.equal(r.stoppedBecause, 'no_targets');
  assert.equal(r.rounds, 0);
  assert.equal(h.resumed, 1);
  assert.deepEqual(r.perTarget, {});
});

test('targets are visited round-robin and duplicates are ignored', async () => {
  const h = rig();
  const r = await h.run({ targets: ['a', 'b', 'a', 'c'], maxRounds: 2 });
  assert.deepEqual(h.calls.map((c) => c.target), ['a', 'b', 'c', 'a', 'b', 'c']);
  assert.deepEqual(Object.keys(r.perTarget), ['a', 'b', 'c']);
  assert.equal(r.perTarget.b.runs, 2);
});

// ---------------------------------------------------------------------------------------------
// Backoff, failures, resume
// ---------------------------------------------------------------------------------------------

test('idle backoff doubles the sleep up to 4x the base and resets after real work', async () => {
  const idleRounds = new Set([1, 2, 3, 5, 6]);
  const h = rig((_t, _c, n) => [idleRounds.has(n) ? sum('no_candidate', 0, 0, 'no_candidate') : sum('withheld')]);
  const r = await h.run({ maxRounds: 6 });
  assert.equal(r.rounds, 6);
  assert.deepEqual(h.sleeps, [40, 80, 80, 20, 40].map((m) => m * MIN));
  const backoffs = h.events().filter((e) => e.type === 'idle_backoff');
  assert.deepEqual(backoffs.map((e) => e.multiplier), [2, 4, 4, 1, 2]);
  assert.deepEqual(backoffs.map((e) => e.reset), [undefined, undefined, undefined, true, undefined]);
  assert.ok(h.lines().some((l) => l.endsWith('round 3: idle backoff multiplier=4 intervalMinutes=80')));
});

test('a round with only some no_candidate summaries is real work', async () => {
  const h = rig(() => [sum('no_candidate'), sum('withheld')]);
  await h.run({ maxRounds: 3 });
  assert.deepEqual(h.sleeps, [20 * MIN, 20 * MIN]);
});

test('empty and malformed summaries add nothing and do not trigger backoff', async () => {
  const bad = { runId: 'x', outcome: 'failed', spentUsd: Number.NaN, prsOpened: -3 } as RunSummary;
  const h = rig((_t, _c, n) => (n === 1 ? [] : [bad]));
  const r = await h.run({ maxRounds: 3 });
  assert.equal(r.spentUsd, 0);
  assert.equal(r.prsOpened, 0);
  assert.deepEqual(h.sleeps, [20 * MIN, 20 * MIN]);
  assert.ok(h.lines().some((l) => l.endsWith('round 1: target bottle finished outcome=none spentUsd=0.00')));
});

test('three consecutive failures skip a target for the rest of the night', async () => {
  const h = rig((target) => {
    if (target === 'bad') throw new Error('kaboom');
    return [sum('withheld', 0.5)];
  });
  const r = await h.run({ targets: ['bad', 'good'], maxRounds: 6 });
  assert.deepEqual(r.perTarget.bad, { runs: 3, failures: 3, skipped: true });
  assert.deepEqual(r.perTarget.good, { runs: 6, failures: 0, skipped: false });
  assert.equal(h.calls.filter((c) => c.target === 'bad').length, 3);
  assert.equal(r.stoppedBecause, 'rounds');
  assert.equal(r.spentUsd, 3);
  const skipped = h.events().filter((e) => e.type === 'target.skipped');
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].target, 'bad');
  assert.equal(skipped[0].round, 3);
  assert.equal(skipped[0].reason, '3 consecutive failures');
  const failed = h.events().filter((e) => e.type === 'target.failed');
  assert.deepEqual(failed.map((e) => e.consecutiveFailures), [1, 2, 3]);
  assert.match(String(failed[0].error), /^Error: kaboom$/);
  assert.ok(h.lines().some((l) => l.endsWith(' round 3: target bad skipped reason="3 consecutive failures"')));
});

test('a success resets the consecutive failure counter', async () => {
  const script = ['fail', 'fail', 'ok', 'fail', 'fail', 'ok'];
  const h = rig((_t, _c, n) => {
    if (script[n - 1] === 'fail') throw new Error('flaky');
    return [sum('withheld')];
  });
  const r = await h.run({ maxRounds: 6 });
  assert.deepEqual(r.perTarget.bottle, { runs: 6, failures: 4, skipped: false });
  assert.equal(r.stoppedBecause, 'rounds');
});

test('when every target is skipped the night ends with no_targets, before another sleep', async () => {
  const h = rig(() => {
    throw new Error('always');
  });
  const r = await h.run();
  assert.equal(r.stoppedBecause, 'no_targets');
  assert.equal(r.rounds, 3);
  assert.deepEqual(h.sleeps, [20 * MIN, 20 * MIN], 'failure-only rounds neither back off nor reset');
});

test('a thrown non-Error value is logged as text', async () => {
  const h = rig(() => {
    throw 'plain string';
  });
  await h.run({ maxRounds: 1 });
  const failed = h.events().find((e) => e.type === 'target.failed');
  assert.equal(failed?.error, 'plain string');
});

test('resume runs once at the start and its spend and PRs count against the night', async () => {
  const h = rig(undefined, async () => [sum('verified', 4.5, 1), sum('withheld', 0.25, 0)]);
  const r = await h.run({ budgetUsd: 10, maxRounds: 2 });
  assert.equal(h.resumed, 1);
  assert.deepEqual(h.calls[0].caps, { budgetUsd: 5.25, maxPrs: 2 });
  assert.equal(r.spentUsd, 4.75);
  assert.equal(r.prsOpened, 1);
  const resumed = h.events().find((e) => e.type === 'watch.resumed');
  assert.equal(resumed?.runs, 2);
  assert.equal(resumed?.spentUsd, 4.75);
  assert.equal(resumed?.prsOpened, 1);
  assert.deepEqual(types(h).slice(0, 3), ['watch.started', 'watch.resumed', 'round.started']);
});

test('resume that exhausts the budget leaves no target call', async () => {
  const h = rig(undefined, async () => [sum('verified', 25, 0)]);
  const r = await h.run();
  assert.equal(r.stoppedBecause, 'budget');
  assert.equal(h.calls.length, 0);
  assert.equal(r.rounds, 0);
});

test('a resume that throws is logged and the night carries on', async () => {
  const h = rig(undefined, async () => {
    throw new Error('lock held');
  });
  const r = await h.run({ maxRounds: 1 });
  assert.equal(r.rounds, 1);
  const resumed = h.events().find((e) => e.type === 'watch.resumed');
  assert.equal(resumed?.error, 'Error: lock held');
  assert.equal(resumed?.runs, 0);
  assert.ok(h.lines()[1].endsWith('watch resumed runs=0 spentUsd=0.00 prsOpened=0 error="Error: lock held"'));
});

test('options are validated', async () => {
  const h = rig();
  for (const bad of [
    { intervalMinutes: -1 },
    { maxHours: Number.NaN },
    { budgetUsd: Number.POSITIVE_INFINITY },
    { maxPrs: -2 },
    { maxRounds: 1.5 },
    { maxRounds: -1 },
  ]) {
    await assert.rejects(h.run(bad), RangeError);
  }
  assert.equal(h.resumed, 0);
  assert.equal(h.calls.length, 0);
});

test('defaults: 20 minutes, 8 hours, $20 and 3 PRs', async () => {
  const h = rig();
  await h.run({ maxRounds: 2 });
  assert.deepEqual(h.calls[0].caps, { budgetUsd: 20, maxPrs: 3 });
  assert.deepEqual(h.sleeps, [20 * MIN]);
  const started = h.events()[0];
  assert.equal(started.intervalMinutes, 20);
  assert.equal(started.maxHours, 8);
});

// ---------------------------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------------------------

test('night.log lines and night.jsonl events have the documented formats', async () => {
  const h = rig((_t, _c, n) => [sum('withheld', n === 1 ? 0.5 : 1, 0, 'no_failing_test')]);
  h.now = Date.parse('2026-12-17T21:50:03Z');
  const r = await h.run({ maxRounds: 2 });
  const t0 = '2026-12-17T21:50:03Z';
  const t1 = '2026-12-17T22:10:03Z';
  assert.deepEqual(h.lines(), [
    `${t0} watch started targets=bottle intervalMinutes=20 maxHours=8 budgetUsd=20.00 maxPrs=3`,
    `${t0} watch resumed runs=0 spentUsd=0.00 prsOpened=0`,
    `${t0} round 1: started remainingUsd=20.00 remainingPrs=3`,
    `${t0} round 1: target bottle started budgetUsd=20.00 maxPrs=3`,
    `${t0} round 1: target bottle finished outcome=withheld reason=no_failing_test spentUsd=0.50`,
    `${t0} round 1: sleeping minutes=20`,
    `${t1} round 2: started remainingUsd=19.50 remainingPrs=3`,
    `${t1} round 2: target bottle started budgetUsd=19.50 maxPrs=3`,
    `${t1} round 2: target bottle finished outcome=withheld reason=no_failing_test spentUsd=1.00`,
    `${t1} watch finished stoppedBecause=rounds rounds=2 spentUsd=1.50 prsOpened=0`,
  ]);
  assert.deepEqual(types(h), [
    'watch.started',
    'watch.resumed',
    'round.started',
    'target.started',
    'target.finished',
    'sleeping',
    'round.started',
    'target.started',
    'target.finished',
    'watch.finished',
  ]);
  const events = h.events();
  assert.equal(events[0].ts, '2026-12-17T21:50:03.000Z');
  assert.deepEqual(events[4], {
    round: 1,
    target: 'bottle',
    runs: 1,
    outcomes: ['withheld'],
    outcome: 'withheld',
    reason: 'no_failing_test',
    spentUsd: 0.5,
    prsOpened: 0,
    ts: '2026-12-17T21:50:03.000Z',
    type: 'target.finished',
  });
  assert.equal(events[5].minutes, 20);
  const finished = events[9];
  assert.equal(finished.stoppedBecause, 'rounds');
  assert.deepEqual(finished.perTarget, r.perTarget);
  assert.deepEqual(r, {
    rounds: 2,
    spentUsd: 1.5,
    prsOpened: 0,
    stoppedBecause: 'rounds',
    perTarget: { bottle: { runs: 2, failures: 0, skipped: false } },
  });
});

test('untrusted text is redacted and cannot forge log lines', async () => {
  const secret = 'ghp_supersecretvalue1';
  const h = rig((target) => {
    if (target.startsWith('bad')) throw new Error(`boom\n2026-12-17T00:00:00Z forged line ${secret} Bearer abc.def`);
    return [sum('withheld', 0, 0, `why\n${secret}`)];
  });
  await h.run({ targets: ['bad name\nforged', 'ok'], maxRounds: 1, env: { GITHUB_TOKEN: secret } });
  for (const name of ['night.log', 'night.jsonl', 'heartbeat.json'] as const) {
    const text = h.files(name);
    assert.equal(text.includes(secret), false, name);
    assert.equal(text.includes('abc.def'), false, name);
  }
  const lines = h.lines();
  for (const line of lines) assert.match(line, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ /);
  assert.ok(lines.some((l) => l.includes('[REDACTED]') && l.includes('target "bad name\\nforged" failed')));
  assert.ok(lines.some((l) => l.includes('reason="why\\n[REDACTED]"')));
  for (const e of h.events()) assert.equal(typeof e.ts, 'string');
});

test('logs are append-only across nights and survive a torn last line', async () => {
  const h = rig();
  const dir = join(h.cwd, 'runs', 'watch');
  mkdirSync(dir, { recursive: true });
  const oldJsonl = '{"type":"watch.started","ts":"old"}\n{"type":"watch.fin';
  const oldLog = 'old line\npartial';
  writeFileSync(join(dir, 'night.jsonl'), oldJsonl);
  writeFileSync(join(dir, 'night.log'), oldLog);
  await h.run({ maxRounds: 1 });
  const jsonl = h.files('night.jsonl');
  assert.ok(jsonl.startsWith(`${oldJsonl}\n`), 'earlier bytes are untouched');
  const lines = jsonl.trimEnd().split('\n');
  assert.equal(lines[1], '{"type":"watch.fin');
  assert.deepEqual(lines.slice(2).map((l) => (JSON.parse(l) as { type: string }).type).slice(0, 2), ['watch.started', 'watch.resumed']);
  const log = h.files('night.log');
  assert.ok(log.startsWith(`${oldLog}\n`));
  assert.match(h.lines()[2], /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ watch started /);
});

test('empty log files and a second night both append cleanly', async () => {
  const h = rig();
  const dir = join(h.cwd, 'runs', 'watch');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'night.jsonl'), '');
  writeFileSync(join(dir, 'night.log'), '');
  await h.run({ maxRounds: 1 });
  const first = h.files('night.jsonl');
  assert.equal(JSON.parse(first.split('\n')[0]).type, 'watch.started');
  await h.run({ maxRounds: 1 });
  const second = h.files('night.jsonl');
  assert.ok(second.startsWith(first));
  assert.equal(second.trimEnd().split('\n').length, 2 * first.trimEnd().split('\n').length);
  assert.equal(h.files('night.log').includes('\n\n'), false);
});

// ---------------------------------------------------------------------------------------------
// Heartbeat
// ---------------------------------------------------------------------------------------------

test('the heartbeat is rewritten atomically (temp file, then rename) on every step', async () => {
  const h = rig((_t, _c, n) => [sum(n === 1 ? 'verified' : 'withheld', 1.5, n === 1 ? 1 : 0)]);
  const file = join(h.cwd, 'runs', 'watch', 'heartbeat.json');
  const writes: { file: string; mainWasValid: boolean }[] = [];
  const renames: [string, string][] = [];
  const snapshots: Record<string, unknown>[] = [];
  const ops: AtomicOps = {
    writeTemp(f, text) {
      // While the temp file is being written the real heartbeat must still be a complete document.
      const mainWasValid = !existsSync(file) || typeof JSON.parse(readFileSync(file, 'utf8')) === 'object';
      DEFAULT_ATOMIC_OPS.writeTemp(f, text);
      writes.push({ file: f, mainWasValid });
    },
    rename(from, to) {
      DEFAULT_ATOMIC_OPS.rename(from, to);
      renames.push([from, to]);
      snapshots.push(JSON.parse(readFileSync(to, 'utf8')) as Record<string, unknown>);
    },
  };
  await h.run({ maxRounds: 2, ops });
  assert.equal(writes.length, renames.length);
  assert.ok(writes.every((w) => w.file === `${file}.tmp` && w.mainWasValid));
  assert.ok(renames.every(([from, to]) => from === `${file}.tmp` && to === file));
  assert.equal(snapshots.length, h.events().length, 'one heartbeat per logged step');
  for (const s of snapshots) assert.deepEqual(Object.keys(s).sort(), ['prsOpened', 'round', 'spentUsd', 'status', 'ts']);
  assert.deepEqual([...new Set(snapshots.map((s) => s.status))], ['starting', 'resumed', 'running', 'sleeping', 'finished']);
  assert.deepEqual(snapshots[0], { ts: '2026-12-17T22:00:00.000Z', round: 0, status: 'starting', spentUsd: 0, prsOpened: 0 });
  assert.deepEqual(JSON.parse(h.files('heartbeat.json')), {
    ts: '2026-12-17T22:20:00.000Z',
    round: 2,
    status: 'finished',
    spentUsd: 3,
    prsOpened: 1,
  });
  assert.equal(existsSync(`${file}.tmp`), false);
});
