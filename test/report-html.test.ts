import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { renderReport, writeReport } from '../src/report.ts';
import type { ReportEvent, ReportInput } from '../src/report.ts';
import { renderReportHtml } from '../src/report-html.ts';
import type { LedgerEntry, RunCounters } from '../src/ledger.ts';
import { buildReceipt } from '../src/verifier.ts';
import type { Check, Receipt } from '../src/verifier.ts';

mkdirSync(resolve('.work'), { recursive: true });
const root = mkdtempSync(resolve('.work', 'test-report-html-'));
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
const receipt = (key: string, over: { failingOutput?: string; passingOutput?: string; sonar?: Check } = {}): Receipt =>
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
      sonar: over.sonar ?? ok,
    },
    oneLineDiff: '- a - b  + a + b',
    failingOutput: over.failingOutput ?? 'AssertionError: expected 3',
    passingOutput: over.passingOutput ?? '1 passed',
    totalSec: 4,
    costUsd: 0.5,
    createdAt: 'x',
  });

const base = (over: Partial<ReportInput> = {}): ReportInput => ({ runId: 'r1', entries: [], run, receipts: new Map(), events: [], ...over });

const HEADINGS = ['Bugs you would have shipped', 'Withheld items', 'What went wrong', 'The night, step by step', 'Spend and timings'];

test('an empty run still renders every section, in order, with the counters', () => {
  const html = renderReportHtml(base());
  const at = HEADINGS.map((h) => html.indexOf(`<h2>${h}</h2>`));
  assert.ok(at.every((i) => i > 0));
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<h1>Vigil morning report: r1<\/h1>/);
  assert.match(html, /Tonight in one line: 0 findings examined, 0 verified, 0 withheld or failed, \$1\.50 spent\./);
  assert.match(html, /<b>0<\/b><span>Findings examined<\/span>/);
  assert.match(html, /<b>\$1\.50 of \$20\.00<\/b><span>Spent of budget<\/span>/);
  assert.match(html, /<b>1 of 3<\/b><span>PRs opened<\/span>/);
  assert.match(html, /None this run\./);
  assert.match(html, /<h2>Withheld items<\/h2>\n<p class="muted">None\.<\/p>/);
  assert.match(html, /Nothing went wrong that the log recorded\./);
  assert.match(html, /No steps were recorded\./);
  assert.match(html, /No step timings recorded\./);
  assert.match(html, /<span class="bar" style="width:7\.5%">/);
});

test('one verified finding gets a card with badges, the diff, expected/actual and collapsible outputs', () => {
  const html = renderReportHtml(
    base({
      entries: [entry('P', 'pr_opened', { pr: { number: 2, url: 'https://github.com/o/r/pull/2' } })],
      receipts: new Map([['P', receipt('P')]]),
    }),
  );
  assert.match(html, /<h3>python:S930 in <code>src\/a\.py:3<\/code><\/h3>/);
  assert.match(html, /<p>wrong arg count <span class="key">issue P<\/span><\/p>/);
  assert.match(html, /State: pr_opened <a href="https:\/\/github\.com\/o\/r\/pull\/2" rel="noopener noreferrer">PR #2<\/a>/);
  for (const name of ['testFailsOnBase', 'testPassesOnPatch', 'suiteNoNewFailures', 'diffScope', 'sonar']) {
    assert.ok(html.includes(`<span class="badge pass">✓ ${name}: pass</span>`), name);
  }
  assert.match(html, /One-line diff: <code>- a - b {2}\+ a \+ b<\/code>/);
  assert.match(html, /Expected\/actual: expected 3, got -1/);
  assert.match(html, /<details><summary>Failing output on the base<\/summary><pre>AssertionError: expected 3<\/pre><\/details>/);
  assert.match(html, /<details><summary>Passing output on the patch<\/summary><pre>1 passed<\/pre><\/details>/);
  assert.match(html, /<b>1<\/b><span>Verified<\/span>/);
});

test('a card shows a failed check as a fail badge, omits a missing excerpt and the line when null, and marks empty output', () => {
  const r = receipt('V', { failingOutput: '  ', sonar: { ok: false } });
  r.checks.testFailsOnBase = { ok: true };
  r.verdict = 'pass';
  const html = renderReportHtml(base({ entries: [entry('V', 'verified', { line: null })], receipts: new Map([['V', r]]) }));
  assert.match(html, /<span class="badge fail">✗ sonar: fail<\/span>/);
  assert.match(html, /in <code>src\/a\.py<\/code>/);
  assert.doesNotMatch(html, /Expected\/actual/);
  assert.match(html, /<pre>\(no output\)<\/pre>/);
  assert.doesNotMatch(html, /PR #/);
});

test('findings without a passing receipt are not claimed as shipped', () => {
  const failing = receipt('B', { sonar: { ok: false } });
  const html = renderReportHtml(base({ entries: [entry('A', 'verified'), entry('B', 'verified'), entry('C', 'withheld')], receipts: new Map([['B', failing]]) }));
  assert.match(html, /None this run\./);
  assert.doesNotMatch(html, /<article/);
});

test('only plain github.com URLs become links; others show the PR number as text', () => {
  const html = (url: string): string =>
    renderReportHtml(base({ entries: [entry('P', 'pr_opened', { pr: { number: 9, url } })], receipts: new Map([['P', receipt('P')]]) }));
  for (const url of ['https://example.invalid/9', 'javascript:alert(1)', 'https://github.com.evil.example/9', 'https://github.com/o/r"onmouseover="x', 'http://github.com/o/r/pull/9']) {
    const out = html(url);
    assert.doesNotMatch(out, /<a /, url);
    assert.match(out, /State: pr_opened PR #9<\/p>/, url);
  }
  assert.match(html('https://github.com/o/r/pull/9'), /<a href="https:\/\/github\.com\/o\/r\/pull\/9" rel="noopener noreferrer">PR #9<\/a>/);
});

test('every kind of dynamic text is escaped, including <script>, quotes and ampersands', () => {
  const evil = '<script>alert("x&y")</script>';
  const escaped = '&lt;script&gt;alert(&quot;x&amp;y&quot;)&lt;/script&gt;';
  const html = renderReportHtml(
    base({
      runId: evil,
      entries: [
        entry('P', 'verified', { message: evil, file: `a"${evil}.py`, rule: evil }),
        entry('W', 'withheld', { withheld: { reason: evil, step: evil } }),
      ],
      receipts: new Map([['P', receipt('P', { failingOutput: `FAIL ${evil}`, passingOutput: `ok ${evil}` })]]),
      events: [
        { type: 'step.error', step: 'fix', issueKey: 'K', message: evil },
        { type: 'step.finished', step: evil, issueKey: evil, ms: 10 },
        { type: 'resume', ts: evil },
      ],
    }),
  );
  assert.doesNotMatch(html, /<script/i);
  assert.ok(!html.includes('alert("x&y")'));
  assert.ok(html.includes(`<p>${escaped} <span class="key">issue P</span></p>`), 'issue message');
  assert.ok(html.includes(`<code>a&quot;${escaped}.py:3</code>`), 'file name');
  assert.ok(html.includes(`<pre>FAIL ${escaped}</pre>`), 'failing output');
  assert.ok(html.includes(`<pre>ok ${escaped}</pre>`), 'passing output');
  assert.ok(html.includes(`<li>A step errored in fix for K: ${escaped}</li>`), 'event message');
  assert.ok(html.includes(`<span class="chip">${escaped}</span>`), 'withheld reason');
  assert.ok(html.includes(`resumed at ${escaped}`), 'restart timestamp');
  assert.ok(html.includes(`<h1>Vigil morning report: ${escaped}</h1>`), 'run id');
  assert.ok(html.includes(`<title>Vigil morning report: ${escaped}</title>`));
});

test('the page is self-contained: no script, no network resource, no external stylesheet or font', () => {
  const html = renderReportHtml(
    base({
      entries: [entry('P', 'pr_opened', { pr: { number: 2, url: 'https://github.com/o/r/pull/2' } }), entry('W', 'withheld', { withheld: { reason: 'regression', step: 'verify' } })],
      receipts: new Map([['P', receipt('P')]]),
      events: [{ type: 'step.finished', step: 'fix', ms: 5 }, { type: 'resume' }],
    }),
  );
  const withoutPrLinks = html.replace(/<a href="https:\/\/github\.com\/[\w.~/-]+" rel="noopener noreferrer">/g, '<a>');
  assert.doesNotMatch(withoutPrLinks, /https?:\/\//);
  assert.doesNotMatch(html, /<script|<link|<iframe|<img|<object|<embed|@import|@font-face|url\(|\ssrc=/i);
  assert.doesNotMatch(html, /\son\w+=/i, 'no inline event handlers');
  assert.match(html, /<style>/);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"/);
  assert.match(html, /@media print/);
});

test('many withheld items each get a state chip, a reason chip and the step', () => {
  const entries = Array.from({ length: 30 }, (_, i) => entry(`W${String(i).padStart(2, '0')}`, 'withheld', { withheld: { reason: `reason-${i}`, step: 'verify' } }));
  entries.push(entry('F', 'failed', { failure: { reason: 'boom', step: 'test', fromState: 'scouted' } }), entry('S', 'skipped', { skipReason: 'budget' }), entry('U', 'withheld'));
  const html = renderReportHtml(base({ entries }));
  assert.equal(html.match(/<span class="chip state">withheld<\/span>/g)?.length, 31);
  assert.match(html, /<li>W07 \(python:S930, <code>src\/a\.py<\/code>\) <span class="chip state">withheld<\/span> <span class="chip">reason-7<\/span> <span class="chip">at verify<\/span><\/li>/);
  assert.match(html, /<li>F \(.*<span class="chip state">failed<\/span> <span class="chip">boom<\/span> <span class="chip">at test<\/span><\/li>/);
  assert.match(html, /<li>S \(.*<span class="chip state">skipped<\/span> <span class="chip">budget<\/span><\/li>/);
  assert.match(html, /<li>U \(.*<span class="chip">unknown<\/span><\/li>/);
  assert.match(html, /<b>33<\/b><span>Findings examined<\/span>/);
  assert.match(html, /<b>33<\/b><span>Withheld or failed<\/span>/);
  assert.ok(html.indexOf('<li>F ') < html.indexOf('<li>S ') && html.indexOf('<li>S ') < html.indexOf('<li>U ') && html.indexOf('<li>U ') < html.indexOf('<li>W00 '), 'sorted by issue key');
});

test('what went wrong repeats the markdown report sentences exactly', () => {
  const events: ReportEvent[] = [
    { type: 'step.error', step: 'fix', issueKey: 'K1', error: 'spawn failed' },
    { type: 'test.sanity_failed', issueKey: 'K4', kind: 'collection-error' },
    { type: 'cap.max_prs', issueKey: 'K6' },
  ];
  const input = base({ events });
  const html = renderReportHtml(input);
  const lines = renderReport(input)
    .split('\n')
    .filter((l) => l.startsWith('- A ') || l.startsWith('- The '));
  assert.equal(lines.length, 3);
  for (const line of lines) assert.ok(html.includes(`<li>${line.slice(2)}</li>`), line);
});

test('a run with restarts shows proportional bars, restart markers and steps that were cut off', () => {
  const html = renderReportHtml(
    base({
      events: [
        { type: 'step.started', step: 'scout' },
        { type: 'step.finished', step: 'scout', ms: 1000 },
        { type: 'step.started', step: 'fix', issueKey: 'K1' },
        { type: 'step.started', step: 'test', issueKey: 'K1' },
        { type: 'step.finished', step: 'test', issueKey: 'K1', ms: 4000 },
        { type: 'resume', ts: 'T1' },
        { type: 'step.started', step: 'fix', issueKey: 'K1' },
        { type: 'step.finished', step: 'fix', issueKey: 'K1', ms: 2000 },
        { type: 'step.finished', step: 'orphan', ms: 'x' },
        { type: 'resume' },
        { type: 'step.finished', step: 'fix', issueKey: 'K1', ms: -5 },
        { type: 'step.finished', ms: 9 },
        { type: 'step.started', step: 7 },
        { type: 'other' },
      ],
    }),
  );
  const timeline = html.slice(html.indexOf('<ol class="timeline">'), html.indexOf('</ol>'));
  const rows = timeline.split('\n').filter((l) => l.startsWith('<li'));
  assert.equal(rows.length, 8);
  assert.match(rows[0] as string, /scout.*width:25\.0%.*1\.0s/);
  assert.match(rows[1] as string, /fix <small class="muted">K1<\/small>.*bar cut.*cut off/);
  assert.match(rows[2] as string, /test.*width:100\.0%.*4\.0s/);
  assert.equal(rows[3], '<li class="restart">↻ Restart 1: resumed at T1</li>');
  assert.match(rows[4] as string, /fix.*width:50\.0%.*2\.0s/);
  assert.match(rows[5] as string, /orphan.*width:1\.0%.*0\.0s/);
  assert.equal(rows[6], '<li class="restart">↻ Restart 2: resumed at unknown time</li>');
  assert.match(rows[7] as string, /fix.*width:1\.0%.*0\.0s/);
});

test('the timeline is capped and says how many rows were left out', () => {
  const events: ReportEvent[] = Array.from({ length: 450 }, () => ({ type: 'step.finished', step: 'fix', ms: 100 }));
  const html = renderReportHtml(base({ events }));
  assert.equal(html.match(/<li class="row">/g)?.length, 400);
  assert.match(html, /50 more rows not shown\./);
  assert.match(html, /<td class="num">450<\/td><td class="num">45\.0s<\/td><td class="num">0\.1s<\/td>/);
});

test('spend lists per-step totals sorted by name', () => {
  const html = renderReportHtml(
    base({
      run: { ...run, budgetUsd: 0 },
      events: [
        { type: 'step.finished', step: 'test', ms: 1500 },
        { type: 'step.finished', step: 'fix', ms: 2000 },
        { type: 'step.finished', step: 'test', ms: 500 },
      ],
    }),
  );
  assert.ok(html.indexOf('<td>fix</td>') < html.indexOf('<td>test</td>'));
  assert.match(html, /<td>test<\/td><td class="num">2<\/td><td class="num">2\.0s<\/td><td class="num">1\.0s<\/td>/);
  assert.match(html, /<span class="bar" style="width:0\.0%">/);
  assert.match(renderReportHtml(base({ run: { ...run, spentUsd: 50 } })), /<span class="bar" style="width:100\.0%">/);
});

test('long captured output is truncated with a note, short output is left alone', () => {
  const long = `${'x'.repeat(4000)}${'y'.repeat(123)}`;
  const html = renderReportHtml(base({ entries: [entry('P', 'verified')], receipts: new Map([['P', receipt('P', { failingOutput: long, passingOutput: 'z'.repeat(4000) })]]) }));
  assert.ok(html.includes(`<pre>${'x'.repeat(4000)}\n… truncated, 123 more characters</pre>`));
  assert.ok(!html.includes('yyy'));
  assert.ok(html.includes(`<pre>${'z'.repeat(4000)}</pre>`));
});

test('rendering is deterministic and independent of entry order', () => {
  const input = base({
    entries: [entry('B', 'verified'), entry('A', 'verified'), entry('C', 'withheld')],
    receipts: new Map([
      ['A', receipt('A')],
      ['B', receipt('B')],
    ]),
    events: [{ type: 'step.finished', step: 'fix', ms: 3 }, { type: 'resume', ts: 'T' }],
  });
  const html = renderReportHtml(input);
  assert.equal(renderReportHtml(input), html);
  assert.equal(renderReportHtml({ ...input, entries: [...input.entries].reverse() }), html);
  assert.ok(html.indexOf('issue A<') < html.indexOf('issue B<'));
});

test('writeReport writes report.html next to report.md, atomically, and a secret stops both', () => {
  const cwd = join(root, 'ws');
  const runDir = join(cwd, 'runs', 'r1');
  mkdirSync(join(runDir, 'receipts'), { recursive: true });
  writeFileSync(join(runDir, 'receipts', 'P.json'), JSON.stringify(receipt('P')));
  writeFileSync(join(runDir, 'events.jsonl'), `${JSON.stringify({ type: 'step.error', step: 'fix', error: 'a & b' })}\n{"type":"resume","ts":"T"}\n`);
  const entries = [entry('P', 'verified')];
  const md = writeReport({ runDir, cwd, runId: 'r1', entries, run, secrets: [] });
  const htmlPath = join(runDir, 'report.html');
  assert.equal(md, join(runDir, 'report.md'));
  const html = readFileSync(htmlPath, 'utf8');
  assert.match(html, /<h3>python:S930 in <code>src\/a\.py:3<\/code><\/h3>/);
  assert.match(html, /A step errored in fix: a &amp; b/);
  assert.match(html, /Restart 1: resumed at T/);
  assert.equal(existsSync(`${htmlPath}.${process.pid}.tmp`), false);
  assert.equal(existsSync(`${md}.${process.pid}.tmp`), false);

  const secretDir = join(cwd, 'runs', 'r2');
  mkdirSync(secretDir, { recursive: true });
  writeFileSync(join(secretDir, 'events.jsonl'), `${JSON.stringify({ type: 'step.error', step: 'fix', error: 'leaked tok-9f8e7d6c5b4a' })}\n`);
  assert.throws(() => writeReport({ runDir: secretDir, cwd, runId: 'r2', entries: [], run, secrets: ['tok-9f8e7d6c5b4a'] }), /refusing to write/);
  assert.equal(existsSync(join(secretDir, 'report.md')), false);
  assert.equal(existsSync(join(secretDir, 'report.html')), false);
});

test('a secret that only appears in the escaped HTML form is still refused, and a failed write leaves no temp file', () => {
  const cwd = join(root, 'ws2');
  const runDir = join(cwd, 'runs', 'r1');
  mkdirSync(join(runDir, 'report.html'), { recursive: true });
  assert.throws(() => writeReport({ runDir, cwd, runId: 'r1', entries: [], run, secrets: [] }));
  assert.equal(existsSync(join(runDir, `report.html.${process.pid}.tmp`)), false);
  assert.equal(existsSync(join(runDir, `report.md.${process.pid}.tmp`)), false);
  assert.throws(() => writeReport({ runDir, cwd, runId: '<run>', entries: [], run, secrets: ['&lt;run&gt;'] }), /refusing to write/, 'html-only text counts');
});
