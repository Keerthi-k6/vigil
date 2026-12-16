import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import {
  DEFAULT_ATOMIC_OPS,
  IllegalTransitionError,
  Ledger,
  LedgerLockError,
  MAX_ATTEMPTS,
  RunState,
  acquireLock,
  atomicWriteJson,
  defaultIsAlive,
  isLegalTransition,
  readJsonWithBackup,
  removeStaleTemps,
} from '../src/ledger.ts';
import type { AtomicOps, NewEntry } from '../src/ledger.ts';

mkdirSync(resolve('.work'), { recursive: true });
const root = mkdtempSync(resolve('.work', 'test-ledger-'));
after(() => rmSync(root, { recursive: true, force: true }));

let counter = 0;
const freshDir = (): string => {
  const d = join(root, `d${counter++}`);
  mkdirSync(d, { recursive: true });
  return d;
};

const entry = (key = 'K1'): NewEntry => ({
  issueKey: key,
  target: 'demo',
  rule: 'python:S930',
  file: 'src/a.py',
  line: 3,
  message: 'm',
  severity: 'MAJOR',
  branch: `vigil/demo/${key}`,
  worktree: `.work/demo/${key}`,
});

const open = (dir: string, extra: Partial<Parameters<typeof Ledger.open>[0]> = {}): Ledger =>
  Ledger.open({ dir, runId: 'run-1', budgetUsd: 10, maxPrs: 2, now: () => 1_766_000_000_000, ...extra });

test('legal transitions are single forward steps or a move to a terminal state', () => {
  assert.equal(isLegalTransition('candidate', 'scouted'), true);
  assert.equal(isLegalTransition('scouted', 'fix_ok'), false);
  assert.equal(isLegalTransition('fix_ok', 'scouted'), false);
  assert.equal(isLegalTransition('fix_ok', 'withheld'), true);
  assert.equal(isLegalTransition('verified', 'pr_opened'), true);
  assert.equal(isLegalTransition('pr_opened', 'failed'), false);
  assert.equal(isLegalTransition('withheld', 'verified'), false);
  assert.equal(isLegalTransition('failed', 'skipped'), false);
});

test('the ledger rejects skipped, backward and terminal-to-progress moves', () => {
  const l = open(freshDir());
  try {
    l.addCandidate(entry());
    assert.throws(() => l.transition('K1', 'worktree_ready'), IllegalTransitionError);
    l.transition('K1', 'scouted');
    l.transition('K1', 'worktree_ready');
    assert.throws(() => l.transition('K1', 'scouted'), /illegal ledger transition for K1: worktree_ready -> scouted/);
    l.withhold('K1', 'no_failing_test', 'test');
    assert.throws(() => l.transition('K1', 'test_written'), IllegalTransitionError);
    assert.deepEqual(l.get('K1')?.withheld, { reason: 'no_failing_test', step: 'test' });
    assert.deepEqual(
      l.get('K1')?.history.map((h) => h.state),
      ['candidate', 'scouted', 'worktree_ready', 'withheld'],
    );
    assert.throws(() => l.addCandidate(entry()), /already has K1/);
    assert.throws(() => l.require('nope'), /no ledger entry/);
  } finally {
    l.release();
  }
});

test('every mutation is persisted: a second open sees it', () => {
  const dir = freshDir();
  const a = open(dir);
  a.addCandidate(entry());
  a.transition('K1', 'scouted', { baseSha: 'abc' });
  a.release();
  const b = open(dir);
  try {
    assert.equal(b.get('K1')?.state, 'scouted');
    assert.equal(b.get('K1')?.baseSha, 'abc');
    assert.equal(b.loadedFrom, 'main');
  } finally {
    b.release();
  }
});

test('atomic write: a failure between the temp write and the rename leaves the old file intact', () => {
  const dir = freshDir();
  const file = join(dir, 'x.json');
  atomicWriteJson(file, { v: 1 });
  const failingRename: AtomicOps = {
    writeTemp: DEFAULT_ATOMIC_OPS.writeTemp,
    rename: () => {
      throw new Error('disk gone');
    },
  };
  assert.throws(() => atomicWriteJson(file, { v: 2 }, failingRename), /disk gone/);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { v: 1 });
  assert.deepEqual(readJsonWithBackup<{ v: number }>(file), { data: { v: 1 }, source: 'main' });
  // The failed write cleaned up after itself.
  assert.deepEqual(removeStaleTemps(dir, 'x.json'), []);
});

test('a ledger write that fails mid-way surfaces the error and the previous state still loads', () => {
  const dir = freshDir();
  const l = open(dir);
  l.addCandidate(entry());
  l.release();
  let fail = false;
  const ops: AtomicOps = {
    writeTemp: DEFAULT_ATOMIC_OPS.writeTemp,
    rename: (a, b) => {
      if (fail) throw new Error('crash before rename');
      DEFAULT_ATOMIC_OPS.rename(a, b);
    },
  };
  const l2 = open(dir, { ops });
  fail = true;
  assert.throws(() => l2.transition('K1', 'scouted'), /crash before rename/);
  l2.release();
  const l3 = open(dir);
  try {
    assert.equal(l3.get('K1')?.state, 'candidate');
  } finally {
    l3.release();
  }
});

test('atomic write keeps one backup generation and falls back to it when the main file is torn', () => {
  const dir = freshDir();
  const file = join(dir, 'ledger.json');
  atomicWriteJson(file, { gen: 1 });
  atomicWriteJson(file, { gen: 2 });
  assert.deepEqual(JSON.parse(readFileSync(`${file}.bak`, 'utf8')), { gen: 1 });
  writeFileSync(file, '{"gen": 3, "trunc');
  assert.deepEqual(readJsonWithBackup<{ gen: number }>(file), { data: { gen: 1 }, source: 'backup' });
  // A corrupt main file must not overwrite the good backup.
  atomicWriteJson(file, { gen: 4 });
  assert.deepEqual(JSON.parse(readFileSync(`${file}.bak`, 'utf8')), { gen: 1 });
  writeFileSync(file, 'nope');
  writeFileSync(`${file}.bak`, 'nope');
  assert.throws(() => readJsonWithBackup(file), /both unreadable/);
  assert.equal(readJsonWithBackup(join(dir, 'missing.json')), null);
});

test('opening the ledger removes stale temp files and loads the backup when the main file is corrupt', () => {
  const dir = freshDir();
  const a = open(dir);
  a.addCandidate(entry());
  a.transition('K1', 'scouted');
  a.release();
  writeFileSync(join(dir, 'ledger.json.4242.tmp'), '{"torn');
  writeFileSync(join(dir, 'other.tmp'), 'keep');
  writeFileSync(join(dir, 'ledger.json'), '{"torn');
  const b = open(dir);
  try {
    assert.deepEqual(b.removedTemps, ['ledger.json.4242.tmp']);
    assert.equal(existsSync(join(dir, 'other.tmp')), true);
    assert.equal(b.loadedFrom, 'backup');
    assert.ok(b.get('K1'));
  } finally {
    b.release();
  }
  assert.deepEqual(removeStaleTemps(join(dir, 'nonexistent'), 'x'), []);
});

test('lock: a live holder blocks, a dead pid is taken over, release removes only our own lock', () => {
  const dir = freshDir();
  const lock = join(dir, 'ledger.lock');
  writeFileSync(lock, JSON.stringify({ pid: 99_999_001 }));
  assert.throws(() => acquireLock(lock, { pid: 5, isAlive: () => true }), LedgerLockError);
  const release = acquireLock(lock, { pid: 5, isAlive: (p) => p !== 99_999_001 });
  assert.equal(JSON.parse(readFileSync(lock, 'utf8')).pid, 5);
  release();
  assert.equal(existsSync(lock), false);

  const first = acquireLock(lock, { pid: 6 });
  writeFileSync(lock, JSON.stringify({ pid: 7 }));
  first();
  assert.equal(existsSync(lock), true, 'someone else now owns the lock');
  rmSync(lock);

  writeFileSync(lock, 'not json');
  const third = acquireLock(lock, { pid: 8, isAlive: () => true });
  third();
});

test('lock: errors other than "already exists" are not mistaken for a held lock', () => {
  const dir = freshDir();
  const sub = join(dir, 'readonly');
  mkdirSync(sub);
  chmodSync(sub, 0o500);
  try {
    assert.throws(() => acquireLock(join(sub, 'ledger.lock')), (e: NodeJS.ErrnoException) => e.code === 'EACCES');
  } finally {
    chmodSync(sub, 0o700);
  }
  assert.equal(defaultIsAlive(process.pid), true);
  assert.equal(defaultIsAlive(2 ** 22 + 12345), false);
});

test('opening a ledger twice in one process is refused while the first holds the lock', () => {
  const dir = freshDir();
  const a = open(dir, { isAlive: () => true });
  assert.throws(() => open(dir, { isAlive: () => true }), LedgerLockError);
  a.release();
  open(dir).release();
});

test('a stale lock from a dead process does not block opening', () => {
  const dir = freshDir();
  writeFileSync(join(dir, 'ledger.lock'), JSON.stringify({ pid: 4_000_001 }));
  const lock = join(dir, 'ledger.lock');
  const l = open(dir, { isAlive: () => false });
  assert.deepEqual(JSON.parse(readFileSync(lock, 'utf8')), { pid: process.pid });
  assert.throws(() => open(dir, { isAlive: () => true }), LedgerLockError);
  l.release();
  assert.equal(existsSync(lock), false);
});

test('caps: budget and max PRs; recordPr counts the PR in the same write', () => {
  const l = open(freshDir());
  try {
    assert.equal(l.capsReached(), null);
    l.addSpend(Number.NaN);
    l.addSpend(-1);
    l.addSpend(4.5);
    l.addSpend(5.5);
    assert.equal(l.run.spentUsd, 10);
    assert.equal(l.capsReached(), 'budget');

    const m = open(freshDir(), { budgetUsd: 100 });
    m.addCandidate(entry('A'));
    for (const s of ['scouted', 'worktree_ready', 'test_written', 'fix_ok', 'verified'] as const) m.transition('A', s);
    m.recordPr('A', { number: 1, url: 'https://example.invalid/1' });
    assert.equal(m.run.prsOpened, 1);
    assert.equal(m.capsReached(), null);
    m.addCandidate(entry('B'));
    for (const s of ['scouted', 'worktree_ready', 'test_written', 'fix_ok', 'verified'] as const) m.transition('B', s);
    m.recordPr('B', { number: 2, url: 'https://example.invalid/2' });
    assert.equal(m.capsReached(), 'max_prs');
    assert.throws(() => m.recordPr('B', { number: 3, url: 'u' }), IllegalTransitionError);
    assert.equal(m.run.prsOpened, 2);
    m.release();
  } finally {
    l.release();
  }
});

test('a new run id resets the counters but keeps the entries; a resumed run keeps its counters', () => {
  const dir = freshDir();
  const a = open(dir);
  a.addCandidate(entry());
  a.addSpend(3);
  a.release();
  const same = open(dir);
  assert.equal(same.run.spentUsd, 3);
  same.release();
  const next = open(dir, { runId: 'run-2' });
  try {
    assert.equal(next.run.spentUsd, 0);
    assert.equal(next.run.id, 'run-2');
    assert.ok(next.get('K1'));
  } finally {
    next.release();
  }
});

test('attempted filter: in-progress and terminal entries are attempted, skipped and retriable failures are not', () => {
  const l = open(freshDir());
  try {
    assert.equal(l.isAttempted('none'), false);
    for (const k of ['A', 'B', 'C', 'D']) l.addCandidate(entry(k));
    assert.equal(l.isAttempted('A'), true);
    l.skip('B', 'cap');
    assert.equal(l.isAttempted('B'), false);
    l.transition('C', 'scouted');
    l.fail('C', 'boom', 'test');
    assert.equal(l.get('C')?.attempts, 1);
    assert.equal(l.isAttempted('C'), false, 'one retry left');
    l.reopenFailed('C');
    assert.equal(l.get('C')?.state, 'scouted');
    l.fail('C', 'boom again', 'test');
    assert.equal(l.get('C')?.attempts, MAX_ATTEMPTS);
    assert.equal(l.isAttempted('C'), true, 'out of retries');
    assert.throws(() => l.reopenFailed('C'), IllegalTransitionError);
    assert.throws(() => l.reopenFailed('A'), IllegalTransitionError);
    l.withhold('D', 'regression', 'verify');
    assert.equal(l.isAttempted('D'), true);

    // A skipped entry can be revived as a fresh candidate.
    l.addCandidate(entry('B'));
    assert.equal(l.get('B')?.state, 'candidate');
    assert.deepEqual(
      l.get('B')?.history.map((h) => h.state),
      ['candidate', 'skipped', 'candidate'],
    );
  } finally {
    l.release();
  }
});

test('resumable lists in-progress entries of the target and retriable failures, in key order', () => {
  const l = open(freshDir());
  try {
    for (const k of ['C', 'A', 'B', 'E']) l.addCandidate(entry(k));
    l.addCandidate({ ...entry('Z'), target: 'other' });
    l.transition('B', 'scouted');
    l.fail('B', 'x', 'test');
    l.withhold('E', 'r', 'verify');
    assert.deepEqual(
      l.resumable('demo').map((e) => e.issueKey),
      ['A', 'B', 'C'],
    );
    l.update('A', { branch: 'changed' });
    assert.equal(l.get('A')?.branch, 'changed');
  } finally {
    l.release();
  }
});

test('skipPending only skips entries that have not started real work', () => {
  const l = open(freshDir());
  try {
    for (const k of ['A', 'B', 'C']) l.addCandidate(entry(k));
    l.transition('B', 'scouted');
    l.transition('C', 'scouted');
    l.transition('C', 'worktree_ready');
    l.transition('C', 'test_written');
    assert.deepEqual(l.skipPending('demo', 'budget'), ['A', 'B']);
    assert.equal(l.get('A')?.skipReason, 'budget');
    assert.equal(l.get('C')?.state, 'test_written');
  } finally {
    l.release();
  }
});

test('run state: pids, current entry, resume counter and status survive a reopen', () => {
  const dir = freshDir();
  const file = join(dir, 'r', 'state.json');
  const first = RunState.openOrCreate(file, { runId: 'r1', target: 'demo', startedAt: 't', once: true });
  assert.equal(first.resumed, false);
  first.state.setCurrent('K1');
  first.state.addPid(123);
  first.state.addPid(123);
  first.state.addPid(456);
  first.state.removePid(456);
  writeFileSync(`${file}.77.tmp`, 'torn');
  const second = RunState.openOrCreate(file, { runId: 'r1', target: 'demo', startedAt: 't2' });
  assert.equal(second.resumed, true);
  assert.deepEqual(second.state.snapshot.pids, [123]);
  assert.equal(second.state.snapshot.current, 'K1');
  assert.equal(second.state.snapshot.resumes, 1);
  assert.equal(second.state.snapshot.once, true);
  assert.equal(existsSync(`${file}.77.tmp`), false);
  second.state.clearPids();
  second.state.setStatus('done');
  assert.equal(RunState.peek(file)?.status, 'done');
  assert.equal(RunState.peek(join(dir, 'missing.json')), null);
});
