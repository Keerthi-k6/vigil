import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { Ledger, RunState } from '../src/ledger.ts';
import { collectStatus, DEFAULT_STALE_MS, formatStatus } from '../src/status.ts';

mkdirSync(resolve('.work'), { recursive: true });
const root = mkdtempSync(resolve('.work', 'test-status-'));
after(() => rmSync(root, { recursive: true, force: true }));

const NOW = Date.parse('2026-12-17T23:00:00Z');
const now = (): number => NOW;
const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const MIN = 60_000;

let counter = 0;
function checkout(): string {
  counter += 1;
  const dir = join(root, `c${counter}`);
  mkdirSync(join(dir, 'runs', 'watch'), { recursive: true });
  return dir;
}

const put = (cwd: string, rel: string, text: string): void => writeFileSync(join(cwd, 'runs', rel), text);
const heartbeat = (cwd: string, hb: object): void => put(cwd, 'watch/heartbeat.json', JSON.stringify(hb));

function seedLedger(cwd: string, release = true): Ledger {
  const ledger = Ledger.open({ dir: join(cwd, 'runs'), runId: 'run-1', budgetUsd: 20, maxPrs: 3, now });
  const base = { target: 'demo', rule: 'python:S930', file: 'a.py', line: 1, message: 'm', severity: 'MAJOR', worktree: '.work/x' };
  for (const key of ['A', 'B', 'C', 'D']) ledger.addCandidate({ ...base, issueKey: key, branch: `vigil/demo/${key}` });
  for (const to of ['scouted', 'worktree_ready', 'test_written'] as const) ledger.transition('B', to);
  ledger.withhold('C', 'no_failing_test', 'test');
  ledger.fail('D', 'boom', 'fix');
  ledger.addSpend(5);
  RunState.openOrCreate(join(cwd, 'runs', 'run-1', 'state.json'), { runId: 'run-1', target: 'demo', startedAt: ago(60 * MIN) }).state.setCurrent('B');
  if (release) ledger.release();
  return ledger;
}

/** Every file under `dir` with its content and mtime, to prove nothing was touched. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        out[`${p}/`] = String(statSync(p).mtimeMs);
        walk(p);
      } else {
        out[p] = `${statSync(p).mtimeMs}:${readFileSync(p, 'utf8')}`;
      }
    }
  };
  walk(dir);
  return out;
}

test('everything missing: a clean empty status', () => {
  const s = collectStatus(checkout(), { now });
  assert.equal(s.ledger, null);
  assert.equal(s.run, null);
  assert.equal(s.runState, null);
  assert.equal(s.heartbeat, null);
  assert.deepEqual(s.events, []);
  assert.deepEqual(s.problems, []);
  assert.equal(formatStatus(s), ['Vigil status', 'ledger: none', 'run: none', 'spend: unknown', 'heartbeat: none', 'last events: none'].join('\n'));
});

test('a missing runs directory is not created or an error', () => {
  const cwd = join(root, 'never-made');
  const s = collectStatus(cwd, { now });
  assert.equal(s.ledger, null);
  assert.throws(() => statSync(cwd), { code: 'ENOENT' });
});

test('a full status shows counts, run, spend, heartbeat and the last ten events', () => {
  const cwd = checkout();
  seedLedger(cwd);
  heartbeat(cwd, { ts: ago(4 * MIN), round: 2, status: 'sleeping', intervalSec: 300 });
  const events = Array.from({ length: 12 }, (_, i) => JSON.stringify({ ts: ago((12 - i) * MIN), type: 'target.finished', round: i, outcome: 'withheld', reason: 'no_failing_test', spentUsd: 1 }));
  put(cwd, 'watch/night.jsonl', `${events.join('\n')}\n`);
  const s = collectStatus(cwd, { now });
  assert.equal(s.events.length, 10);
  assert.equal(s.tornLines, 0);
  assert.deepEqual(s.problems, []);
  const text = formatStatus(s);
  const lines = text.split('\n');
  assert.equal(lines[0], 'Vigil status');
  assert.equal(lines[1], 'ledger: 4 entries (candidate 1, test_written 1, withheld 1, failed 1)');
  assert.equal(lines[2], 'run: run-1 (running), target demo, current B');
  assert.equal(lines[3], 'spend: $5.00 of $20.00 (25%), PRs 0/3');
  assert.equal(lines[4], 'heartbeat: 4m ago, ok, round 2, sleeping');
  assert.equal(lines[5], 'last events:');
  assert.equal(lines.length, 16);
  assert.match(lines[6], /target\.finished round=2 outcome=withheld reason=no_failing_test spentUsd=1$/);
  assert.match(lines[15], /round=11 outcome=withheld/);
});

test('a torn last JSONL line is skipped and counted', () => {
  const cwd = checkout();
  const good = JSON.stringify({ ts: ago(MIN), type: 'sleeping' });
  put(cwd, 'watch/night.jsonl', `${good}\n[1,2]\n{"ts":"2026-12-17T22:5`);
  const s = collectStatus(cwd, { now });
  assert.equal(s.events.length, 1);
  assert.equal(s.tornLines, 2);
  const text = formatStatus(s);
  assert.match(text, /sleeping/);
  assert.match(text, /\(2 unreadable lines skipped\)/);
  put(cwd, 'watch/night.jsonl', `${good}\n{"ts":"2026-12-17T22:5`);
  assert.match(formatStatus(collectStatus(cwd, { now })), /\(1 unreadable line skipped\)/);
  put(cwd, 'watch/night.jsonl', '{"ts":"2026-12');
  const only = formatStatus(collectStatus(cwd, { now }));
  assert.match(only, /last events:\n {2}\(1 unreadable line skipped\)/);
});

test('an event without ts or type still shows', () => {
  const cwd = checkout();
  put(cwd, 'watch/night.jsonl', `${JSON.stringify({ round: 1 })}\n`);
  assert.match(formatStatus(collectStatus(cwd, { now })), / {2}\? event round=1/);
});

test('a big night log is read from its tail without the cut line', () => {
  const cwd = checkout();
  const filler = JSON.stringify({ ts: ago(MIN), type: 'filler', reason: 'x'.repeat(500) });
  const lines = Array.from({ length: 300 }, () => filler);
  lines.push(JSON.stringify({ ts: ago(MIN), type: 'last-one' }));
  put(cwd, 'watch/night.jsonl', `${lines.join('\n')}\n`);
  const s = collectStatus(cwd, { now });
  assert.equal(s.tornLines, 0);
  assert.equal(s.events.length, 10);
  assert.equal(s.events[9].type, 'last-one');
});

test('a night log that is one huge line yields no events and no crash', () => {
  const cwd = checkout();
  put(cwd, 'watch/night.jsonl', `{"reason":"${'y'.repeat(200_000)}"}`);
  const s = collectStatus(cwd, { now });
  assert.deepEqual(s.events, []);
  assert.equal(s.tornLines, 0);
});

test('a stale heartbeat is flagged against three times its interval', () => {
  const cwd = checkout();
  heartbeat(cwd, { ts: ago(10 * MIN), round: 1, status: 'running', intervalSec: 60 });
  const s = collectStatus(cwd, { now });
  assert.equal(s.heartbeat?.stale, true);
  assert.equal(s.heartbeat?.staleAfterMs, 3 * MIN);
  assert.match(formatStatus(s), /heartbeat: 10m ago, STALE \(limit 3m\), round 1, running/);
  heartbeat(cwd, { ts: ago(2 * MIN), intervalMs: 60_000 });
  assert.equal(collectStatus(cwd, { now }).heartbeat?.stale, false);
});

test('a heartbeat without an interval goes stale after thirty minutes', () => {
  const cwd = checkout();
  heartbeat(cwd, { ts: ago(DEFAULT_STALE_MS - MIN) });
  assert.equal(collectStatus(cwd, { now }).heartbeat?.stale, false);
  heartbeat(cwd, { ts: ago(DEFAULT_STALE_MS + MIN), intervalSec: -5 });
  const s = collectStatus(cwd, { now });
  assert.equal(s.heartbeat?.stale, true);
  assert.equal(s.heartbeat?.intervalMs, null);
  assert.match(formatStatus(s), /heartbeat: 31m ago, STALE \(limit 30m\)/);
});

test('a heartbeat with a numeric, future or missing timestamp', () => {
  const cwd = checkout();
  heartbeat(cwd, { ts: NOW - 5000 });
  assert.equal(collectStatus(cwd, { now }).heartbeat?.ageMs, 5000);
  heartbeat(cwd, { ts: ago(-10 * MIN) });
  assert.equal(collectStatus(cwd, { now }).heartbeat?.ageMs, 0);
  heartbeat(cwd, { ts: 'yesterday-ish', round: 'x' });
  const s = collectStatus(cwd, { now });
  assert.equal(s.heartbeat?.ts, null);
  assert.equal(s.heartbeat?.round, null);
  assert.equal(s.heartbeat?.stale, true);
  assert.match(formatStatus(s), /heartbeat: time unknown, STALE/);
});

test('long heartbeat ages are shown in hours and days', () => {
  const cwd = checkout();
  heartbeat(cwd, { ts: ago(120 * MIN) });
  assert.match(formatStatus(collectStatus(cwd, { now })), /heartbeat: 2h ago/);
  heartbeat(cwd, { ts: ago(135 * MIN) });
  assert.match(formatStatus(collectStatus(cwd, { now })), /heartbeat: 2h 15m ago/);
  heartbeat(cwd, { ts: ago(3 * 24 * 60 * MIN) });
  assert.match(formatStatus(collectStatus(cwd, { now })), /heartbeat: 3d ago/);
  heartbeat(cwd, { ts: ago(30_000) });
  assert.match(formatStatus(collectStatus(cwd, { now })), /heartbeat: 30s ago, ok/);
});

test('a torn or odd heartbeat becomes a problem, not an exception', () => {
  const cwd = checkout();
  put(cwd, 'watch/heartbeat.json', '{"ts":"2026-12');
  let s = collectStatus(cwd, { now });
  assert.equal(s.heartbeat, null);
  assert.match(s.problems.join('\n'), /heartbeat unreadable/);
  put(cwd, 'watch/heartbeat.json', '[]');
  s = collectStatus(cwd, { now });
  assert.deepEqual(s.problems, ['heartbeat has an unexpected shape']);
  assert.match(formatStatus(s), /heartbeat: none\nlast events: none\nproblems:\n {2}heartbeat has an unexpected shape$/);
});

test('files that cannot be read at all are reported as problems', () => {
  const cwd = checkout();
  mkdirSync(join(cwd, 'runs', 'watch', 'heartbeat.json'));
  mkdirSync(join(cwd, 'runs', 'watch', 'night.jsonl'));
  const s = collectStatus(cwd, { now });
  assert.equal(s.problems.length, 2);
  assert.match(s.problems[0], /heartbeat unreadable/);
  assert.match(s.problems[1], /night log unreadable/);
  const blocked = checkout();
  rmSync(join(blocked, 'runs', 'watch'), { recursive: true });
  put(blocked, 'watch', 'a file where a directory should be');
  const s2 = collectStatus(blocked, { now });
  assert.equal(s2.problems.length, 2);
});

test('injected readers replace the filesystem', () => {
  const s = collectStatus('/nowhere', {
    now,
    readText: () => JSON.stringify({ ts: ago(MIN), status: 'ok' }),
    readTail: () => `${JSON.stringify({ ts: 't', type: 'x' })}\n`,
  });
  assert.equal(s.heartbeat?.status, 'ok');
  assert.equal(s.events[0].type, 'x');
  const failing = collectStatus('/nowhere', {
    now,
    readText: () => {
      throw new Error('nope');
    },
    readTail: () => {
      throw 'not an error object';
    },
  });
  assert.deepEqual(failing.problems, ['heartbeat unreadable: nope', 'night log unreadable: unknown error']);
});

test('a torn ledger falls back to its backup and says so', () => {
  const cwd = checkout();
  seedLedger(cwd);
  const ledgerFile = join(cwd, 'runs', 'ledger.json');
  writeFileSync(`${ledgerFile}.bak`, readFileSync(ledgerFile));
  writeFileSync(ledgerFile, '{"version":1,"run":{"id"');
  const s = collectStatus(cwd, { now });
  assert.equal(s.ledger?.source, 'backup');
  assert.equal(s.ledger?.total, 4);
  assert.deepEqual(s.problems, ['ledger.json is unreadable; showing ledger.json.bak']);
});

test('a ledger and backup that are both torn, or the wrong shape, are problems', () => {
  const cwd = checkout();
  put(cwd, 'ledger.json', '{"version"');
  let s = collectStatus(cwd, { now });
  assert.equal(s.ledger, null);
  assert.match(s.problems[0], /^ledger unreadable: .*both unreadable/);
  rmSync(join(cwd, 'runs', 'ledger.json'));
  put(cwd, 'ledger.json', '[1]');
  s = collectStatus(cwd, { now });
  assert.deepEqual(s.problems, ['ledger has an unexpected shape']);
});

test('odd ledger content is counted as unknown and sanitized', () => {
  const cwd = checkout();
  const entries = { a: { state: 'candidate' }, b: 'junk', c: { state: 'weird\nstate' }, d: { state: 'zzz' }, e: { state: 'zzz' }, f: { state: 'aaa' } };
  put(cwd, 'ledger.json', JSON.stringify({ version: 1, run: { id: 'r' }, entries }));
  const s = collectStatus(cwd, { now });
  assert.deepEqual(
    s.ledger?.counts.map((c) => `${c.state}:${c.count}`),
    ['candidate:1', 'aaa:1', 'unknown:1', 'weird state:1', 'zzz:2'],
  );
  assert.match(formatStatus(s), /^ledger: 6 entries \(/m);
  assert.match(formatStatus(s), /spend: \? of \?, PRs \?\/\?/);
  put(cwd, 'ledger.json', JSON.stringify({ version: 1, entries: { a: { state: 'failed' } } }));
  const noRun = collectStatus(cwd, { now });
  assert.equal(noRun.run, null);
  assert.match(formatStatus(noRun), /^ledger: 1 entry \(failed 1\)$/m);
  put(cwd, 'ledger.json', JSON.stringify({ version: 1, run: {}, entries: [] }));
  assert.equal(collectStatus(cwd, { now }).ledger?.total, 0);
  assert.match(formatStatus(collectStatus(cwd, { now })), /^ledger: 0 entries$/m);
});

test('the run state is found by the ledger run id, or else the newest readable run', () => {
  const cwd = checkout();
  const state = (id: string, extra: object = {}): void => {
    mkdirSync(join(cwd, 'runs', id), { recursive: true });
    put(cwd, `${id}/state.json`, JSON.stringify({ runId: id, target: 'demo', status: 'done', current: null, resumes: 0, ...extra }));
  };
  state('2026-12-16T22-00-00Z');
  state('2026-12-17T22-00-00Z', { status: 'halted' });
  mkdirSync(join(cwd, 'runs', '2026-12-18T00-00-00Z'));
  assert.equal(collectStatus(cwd, { now }).runState?.runId, '2026-12-17T22-00-00Z');
  assert.match(formatStatus(collectStatus(cwd, { now })), /run: 2026-12-17T22-00-00Z \(halted\), target demo, current none/);
  put(cwd, '2026-12-17T22-00-00Z/state.json', '{"runId"');
  const s = collectStatus(cwd, { now });
  assert.equal(s.runState?.runId, '2026-12-16T22-00-00Z');
  assert.match(s.problems[0], /run state of 2026-12-17T22-00-00Z unreadable/);
  put(cwd, 'ledger.json', JSON.stringify({ version: 1, run: { id: '2026-12-16T22-00-00Z' }, entries: {} }));
  assert.equal(collectStatus(cwd, { now }).runState?.runId, '2026-12-16T22-00-00Z');
  put(cwd, '2026-12-16T22-00-00Z/state.json', '[]');
  const odd = collectStatus(cwd, { now });
  assert.equal(odd.runState, null);
  assert.match(formatStatus(odd), /^run: 2026-12-16T22-00-00Z$/m);
});

test('a run id from the ledger is never used as a path', () => {
  const cwd = checkout();
  mkdirSync(join(cwd, 'outside'));
  writeFileSync(join(cwd, 'outside', 'state.json'), JSON.stringify({ runId: 'evil', status: 'running' }));
  put(cwd, 'ledger.json', JSON.stringify({ version: 1, run: { id: '../outside' }, entries: {} }));
  assert.equal(collectStatus(cwd, { now }).runState, null);
});

test('values read from disk are redacted, flattened and capped', () => {
  const cwd = checkout();
  put(cwd, 'watch/night.jsonl', `${JSON.stringify({ ts: ago(MIN), type: 'target.failed', error: 'bad SONAR_TOKEN=tok-12345678 Bearer abc.def\nforged: line', reason: 'r'.repeat(500) })}\n`);
  const s = collectStatus(cwd, { now, env: { SONAR_TOKEN: 'tok-12345678' } });
  const text = formatStatus(s);
  assert.ok(!text.includes('tok-12345678'));
  assert.ok(!text.includes('abc.def'));
  assert.match(text, /error=bad SONAR_TOKEN=\[REDACTED\] \[REDACTED\] forged: line/);
  assert.ok(s.events[0].detail.length < 200);
  assert.equal(text.split('\n').filter((l) => l.startsWith('forged')).length, 0);
});

test('read-only: the ledger lock is never taken and no file changes', () => {
  const cwd = checkout();
  const live = seedLedger(cwd, false);
  heartbeat(cwd, { ts: ago(MIN), intervalSec: 60 });
  put(cwd, 'watch/night.jsonl', `${JSON.stringify({ ts: ago(MIN), type: 'sleeping' })}\n{"torn`);
  const lockFile = join(cwd, 'runs', 'ledger.lock');
  const before = snapshot(cwd);
  const lockBefore = readFileSync(lockFile, 'utf8');
  // A live Ledger holds the lock: opening the ledger again would throw LedgerLockError.
  assert.throws(() => Ledger.open({ dir: join(cwd, 'runs'), runId: 'run-1', budgetUsd: 1, maxPrs: 1 }), { name: 'LedgerLockError' });
  const s = collectStatus(cwd, { now });
  formatStatus(s);
  assert.equal(s.ledger?.total, 4);
  assert.equal(s.runState?.status, 'running');
  assert.equal(readFileSync(lockFile, 'utf8'), lockBefore);
  assert.deepEqual(snapshot(cwd), before);
  live.release();
});

test('read-only: torn files are never repaired and no backup or temp file appears', () => {
  const cwd = checkout();
  seedLedger(cwd);
  writeFileSync(join(cwd, 'runs', 'ledger.json.bak'), readFileSync(join(cwd, 'runs', 'ledger.json')));
  put(cwd, 'ledger.json', '{"torn');
  put(cwd, 'watch/heartbeat.json', '{"torn');
  const before = snapshot(cwd);
  collectStatus(cwd, { now });
  assert.deepEqual(snapshot(cwd), before);
});
