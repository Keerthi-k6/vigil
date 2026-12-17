import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { readEvents, renderReport, writeReport } from '../src/report.ts';
import type { LedgerEntry, RunCounters } from '../src/ledger.ts';
import { buildReceipt } from '../src/verifier.ts';
import type { Receipt } from '../src/verifier.ts';

mkdirSync(resolve('.work'), { recursive: true });
const root = mkdtempSync(resolve('.work', 'test-report-'));
after(() => rmSync(root, { recursive: true, force: true }));

const run: RunCounters = { id: 'r1', budgetUsd: 20, spentUsd: 1.5, prsOpened: 1, maxPrs: 3 };

const entry = (key: string, state: LedgerEntry['state'], over: Partial<LedgerEntry> = {}): LedgerEntry => ({
  issueKey: key,
  target: 'demo',
  rule: 'python:S930',
  file: 'src/a.py',
  line: 3,
  message: 'wrong arg count',
  severity: 'MAJOR',
  state,
  branch: `vigil/demo/${key}`,
  worktree: `.work/demo/${key}`,
  attempts: 0,
  history: [],
  ...over,
});

const ok = { ok: true };
const receipt = (key: string, over: { failingOutput?: string; verdict?: boolean } = {}): Receipt =>
  buildReceipt({
    issueKey: key,
    target: 'demo',
    baseSha: 'aaa',
    patchSha: 'bbb',
    checks: {
      testFailsOnBase: { ok: true, excerpt: 'expected 3, got -1' },
      testPassesOnPatch: ok,
      suiteNoNewFailures: ok,
      diffScope: ok,
      sonar: { ok: over.verdict ?? true },
    },
    oneLineDiff: '- a - b  + a + b',
    failingOutput: over.failingOutput ?? 'AssertionError: expected 3',
    passingOutput: '1 passed',
    totalSec: 4,
    costUsd: 0.5,
    createdAt: 'x',
  });

test('the report leads with shipped bugs, then withheld items, spend and restarts', () => {
  const md = renderReport({
    runId: 'r1',
    entries: [
      entry('W', 'withheld', { withheld: { reason: 'regression', step: 'verify' } }),
      entry('P', 'pr_opened', { pr: { number: 2, url: 'https://example.invalid/2' } }),
      entry('F', 'failed', { failure: { reason: 'boom', step: 'test', fromState: 'scouted' } }),
      entry('S', 'skipped', { skipReason: 'budget' }),
      entry('U', 'withheld'),
    ],
    run,
    receipts: new Map([['P', receipt('P', { failingOutput: 'has ``` inside' })]]),
    events: [
      { type: 'step.finished', step: 'test', ms: 1500 },
      { type: 'step.finished', step: 'test', ms: 500 },
      { type: 'step.finished', step: 'fix', ms: 2000 },
      { type: 'step.finished', ms: 1 },
      { type: 'resume', ts: 'T1' },
      { type: 'step.started', step: 'verify' },
      { type: 'step.started' },
    ],
  });
  const order = ['## Bugs you would have shipped', '## Withheld items', '## Spend and timings', '## Steps retried after a restart'].map((h) => md.indexOf(h));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order[0] > 0);
  assert.match(md, /### python:S930 in `src\/a\.py:3`/);
  assert.match(md, /One-line diff: `- a - b  \+ a \+ b`/);
  assert.match(md, /Expected\/actual: expected 3, got -1/);
  assert.match(md, /\(https:\/\/example\.invalid\/2\)/);
  assert.match(md, /````\nhas ``` inside\n````/, 'fence grows past backticks in the output');
  assert.match(md, /1 passed/);
  assert.match(md, /- U \(python:S930, `src\/a\.py`\): withheld, unknown/);
  assert.match(md, /- W .*: withheld, regression at verify/);
  assert.match(md, /- F .*: failed, boom at test/);
  assert.match(md, /- S .*: skipped, budget/);
  assert.match(md, /Spent: \$1\.50 of \$20\.00/);
  assert.match(md, /Pull requests opened: 1 of 3/);
  assert.match(md, /- test: 2\.0s over 2 runs/);
  assert.match(md, /- fix: 2\.0s over 1 run\n/);
  assert.match(md, /Restart 1: resumed at T1\n {2}- verify \(re-entered\)/);
});

test('empty runs say so, entries without a passing receipt are not claimed, and rendering is deterministic', () => {
  const input = {
    runId: 'r2',
    entries: [entry('A', 'verified'), entry('B', 'verified')],
    run,
    receipts: new Map([['B', receipt('B', { verdict: false })]]),
    events: [{ type: 'resume' }],
  };
  const md = renderReport(input);
  assert.match(md, /Bugs you would have shipped\n\nNone this run\./);
  assert.match(md, /Withheld items\n\nNone\./);
  assert.match(md, /resumed at unknown time/);
  assert.equal(renderReport(input), md);
  assert.match(renderReport({ ...input, events: [] }), /Steps retried after a restart\n\nNone\./);
  assert.match(renderReport({ ...input, entries: [entry('N', 'verified', { line: null })], receipts: new Map([['N', receipt('N', { failingOutput: ' ' })]]) }), /### python:S930 in `src\/a\.py`[\s\S]*\(no output\)/);
});

test('the one-line summary sits under the title and counts findings with correct plurals', () => {
  const line = (md: string): string => md.split('\n')[2] as string;
  const base = { runId: 'r3', receipts: new Map<string, Receipt>(), events: [] };
  const zero = renderReport({ ...base, entries: [], run });
  assert.equal(zero.split('\n')[1], '');
  assert.equal(line(zero), 'Tonight in one line: 0 findings examined, 0 verified, 0 withheld or failed, $1.50 spent.');
  assert.ok(zero.indexOf('Tonight in one line:') < zero.indexOf('## Bugs you would have shipped'));
  assert.equal(line(renderReport({ ...base, entries: [entry('A', 'verified')], run })), 'Tonight in one line: 1 finding examined, 1 verified, 0 withheld or failed, $1.50 spent.');
  assert.equal(line(renderReport({ ...base, entries: [entry('A', 'withheld')], run: { ...run, spentUsd: 0 } })), 'Tonight in one line: 1 finding examined, 0 verified, 1 withheld or failed, $0.00 spent.');
  const many = renderReport({
    ...base,
    entries: [entry('A', 'verified'), entry('B', 'pr_opened'), entry('C', 'withheld'), entry('D', 'failed'), entry('E', 'skipped'), entry('F', 'candidate')],
    run: { ...run, spentUsd: 12.345 },
  });
  assert.equal(line(many), 'Tonight in one line: 6 findings examined, 2 verified, 3 withheld or failed, $12.35 spent.');
});

test('what went wrong lists problem events in order, after withheld items and before spend', () => {
  const md = renderReport({
    runId: 'r4',
    entries: [entry('W', 'withheld', { withheld: { reason: 'regression', step: 'verify' } })],
    run,
    receipts: new Map(),
    events: [
      { type: 'step.finished', step: 'fix', ms: 1 },
      { type: 'step.error', step: 'fix', issueKey: 'K1', error: 'spawn failed' },
      { type: 'sonar.check_error', issueKey: 'K2', name: 'Error', message: 'HTTP 500' },
      { type: 'guard.violation', issueKey: 'K3', step: 'test', paths: ['a.ts', 'b.ts'] },
      { type: 'test.sanity_failed', issueKey: 'K4', attempt: 1, excerpt: 'no failure seen' },
      { type: 'step.fatal', step: 'scout', error: 'auth rejected' },
      { type: 'pr.error', issueKey: 'K5', error: 'HttpError' },
      { type: 'report.error', error: 'disk full' },
      { type: 'run.aborted', error: 'boom' },
      { type: 'cap.reached', cap: 'budget', skipped: ['X'] },
      { type: 'cap.max_prs', issueKey: 'K6' },
      { type: 'cap.budget', issueKey: 'K7', spentUsd: 20 },
      { type: 'step.error', step: 7, issueKey: null },
      { type: 'constructor' },
      { type: 7 },
    ],
  });
  const section = md.slice(md.indexOf('## What went wrong'), md.indexOf('## Spend and timings'));
  assert.ok(md.indexOf('## Withheld items') < md.indexOf('## What went wrong'));
  assert.ok(md.indexOf('## What went wrong') < md.indexOf('## Spend and timings'));
  assert.equal(
    section,
    [
      '## What went wrong',
      '',
      '- A step errored in fix for K1: spawn failed',
      '- A Sonar check errored for K2: HTTP 500',
      '- Edits outside the allowed paths were reverted in test for K3: a.ts, b.ts',
      '- A new test failed its sanity check for K4: no failure seen',
      '- A step failed fatally in scout: auth rejected',
      '- Opening a pull request failed for K5: HttpError',
      '- Writing the report errored: disk full',
      '- The run was aborted: boom',
      '- A run cap was reached: budget',
      '- The pull request cap was reached for K6.',
      '- The budget cap was reached for K7.',
      '- A step errored.',
      '',
      '',
    ].join('\n'),
  );
  assert.doesNotMatch(section, /regression|\bW\b/, 'withheld findings are not repeated');
});

test('what went wrong reads `kind` from a real test.sanity_failed event, after excerpt and before cap', () => {
  const md = renderReport({
    runId: 'r4k',
    entries: [],
    run,
    receipts: new Map(),
    events: [
      { type: 'test.sanity_failed', issueKey: 'K1', attempt: 1, kind: 'collection-error' },
      { type: 'test.sanity_failed', issueKey: 'K2', kind: 'crash', excerpt: 'no failure seen' },
      { type: 'test.sanity_failed', issueKey: 'K3', kind: 'timeout', message: 'too slow' },
      { type: 'cap.reached', cap: 'budget', kind: 'ignored' },
      { type: 'test.sanity_failed', issueKey: 'K4', kind: ' ' },
    ],
  });
  assert.ok(md.includes('- A new test failed its sanity check for K1: collection-error\n'));
  assert.ok(md.includes('- A new test failed its sanity check for K2: no failure seen\n'));
  assert.ok(md.includes('- A new test failed its sanity check for K3: too slow\n'));
  assert.ok(md.includes('- A run cap was reached: ignored\n'));
  assert.ok(md.includes('- A new test failed its sanity check for K4.\n'));
});

test('what went wrong says so when the log recorded nothing', () => {
  const input = { runId: 'r5', entries: [], run, receipts: new Map<string, Receipt>() };
  const quiet = 'What went wrong\n\nNothing went wrong that the log recorded.\n\n## Spend and timings';
  assert.ok(renderReport({ ...input, events: [] }).includes(quiet));
  assert.ok(renderReport({ ...input, events: [{ type: 'step.finished', step: 'fix', ms: 1 }, { type: 'resume' }] }).includes(quiet));
});

test('what went wrong cuts long messages at 160 characters and collapses newlines', () => {
  const md = renderReport({
    runId: 'r6',
    entries: [],
    run,
    receipts: new Map(),
    events: [
      { type: 'sonar.check_error', issueKey: 'L', message: 'x'.repeat(300) },
      { type: 'step.error', step: 'fix', error: 'first line\n\n  second\r\n\tthird   fourth\n' },
      { type: 'run.aborted', error: 'y'.repeat(160) },
      { type: 'pr.error', error: ' \n ' },
    ],
  });
  assert.ok(md.includes(`- A Sonar check errored for L: ${'x'.repeat(160)}\n`));
  assert.ok(!md.includes('x'.repeat(161)));
  assert.ok(md.includes('- A step errored in fix: first line second third fourth\n'));
  assert.ok(md.includes(`- The run was aborted: ${'y'.repeat(160)}\n`));
  assert.ok(md.includes('- Opening a pull request failed.\n'));
});

test('a secret in a problem event is still refused when the report is written', () => {
  const cwd = join(root, 'ws3');
  const runDir = join(cwd, 'runs', 'r1');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'events.jsonl'), `${JSON.stringify({ type: 'step.error', step: 'fix', issueKey: 'K', error: 'leaked tok-9f8e7d6c5b4a' })}\n`);
  assert.throws(() => writeReport({ runDir, cwd, runId: 'r1', entries: [], run, secrets: ['tok-9f8e7d6c5b4a'] }), /refusing to write/);
  assert.equal(existsSync(join(runDir, 'report.md')), false);
  const path = writeReport({ runDir, cwd, runId: 'r1', entries: [], run, secrets: [] });
  assert.match(readFileSync(path, 'utf8'), /- A step errored in fix for K: leaked tok-9f8e7d6c5b4a/);
});

test('readEvents skips torn lines and a missing file', () => {
  const file = join(root, 'e.jsonl');
  writeFileSync(file, '{"type":"a"}\n\n{"type":"b"\n{"type":"c"}\n');
  assert.deepEqual(readEvents(file).map((e) => e.type), ['a', 'c']);
  assert.deepEqual(readEvents(join(root, 'none.jsonl')), []);
});

test('writeReport reads receipts and events from disk, writes report.md, and refuses to write a secret', () => {
  const cwd = join(root, 'ws');
  const runDir = join(cwd, 'runs', 'r1');
  mkdirSync(join(runDir, 'receipts'), { recursive: true });
  writeFileSync(join(runDir, 'receipts', 'P.json'), JSON.stringify(receipt('P')));
  writeFileSync(join(runDir, 'receipts', 'Q.json'), 'garbage');
  mkdirSync(join(cwd, 'elsewhere'), { recursive: true });
  writeFileSync(join(cwd, 'elsewhere', 'R.json'), JSON.stringify(receipt('R')));
  writeFileSync(join(runDir, 'events.jsonl'), '{"type":"resume","ts":"T"}\n');
  const entries = [entry('P', 'verified'), entry('Q', 'verified'), entry('R', 'pr_opened', { receiptPath: 'elsewhere/R.json' })];
  const path = writeReport({ runDir, cwd, runId: 'r1', entries, run, secrets: [] });
  const md = readFileSync(path, 'utf8');
  assert.equal(path, join(runDir, 'report.md'));
  assert.match(md, /### python:S930/);
  assert.match(md, /Restart 1: resumed at T/);
  assert.equal(md.match(/### python:S930/g)?.length, 2, 'P and R have evidence, Q does not');
  assert.equal(existsSync(`${path}.${process.pid}.tmp`), false);

  assert.throws(() => writeReport({ runDir, cwd, runId: 'r1', entries, run, secrets: ['expected 3, got -1'] }), /refusing to write/);
  assert.equal(readFileSync(path, 'utf8'), md, 'the old report is untouched');
});

test('a failed write leaves no temp file behind', () => {
  const cwd = join(root, 'ws2');
  const runDir = join(cwd, 'runs', 'r1');
  mkdirSync(join(runDir, 'report.md'), { recursive: true });
  assert.throws(() => writeReport({ runDir, cwd, runId: 'r1', entries: [], run, secrets: [] }));
  assert.equal(existsSync(join(runDir, `report.md.${process.pid}.tmp`)), false);
});
