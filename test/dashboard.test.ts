import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import {
  analyzeHold,
  analyzeWatch,
  buildDashboard,
  computeCounters,
  explanationFor,
  formatMinutes,
  headline,
  loadDashboardInput,
  mergeEntries,
  nodeFs,
  parseDemo,
  parseRehearsal,
  plainText,
  prNote,
  prStatus,
  reasonText,
  receiptFor,
  writeDashboard,
} from '../src/dashboard.ts';
import type { DashEntry, DashReceipt, DashboardFs, DashboardInput, PrOutcome, TextFile, TirionSession } from '../src/dashboard.ts';
import { esc } from '../src/report-html.ts';

mkdirSync(resolve('.work'), { recursive: true });
const tmp = mkdtempSync(resolve('.work', 'test-dashboard-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const ROOT = '/repo';

/** In-memory file system keyed by repository-relative path. */
function memFs(files: Record<string, string>): DashboardFs {
  const abs = new Map(Object.entries(files).map(([k, v]) => [join(ROOT, k), v]));
  return {
    read: (p) => abs.get(p) ?? null,
    list(dir) {
      const names = new Set<string>();
      for (const k of abs.keys()) if (k.startsWith(`${dir}/`)) names.add(k.slice(dir.length + 1).split('/')[0] as string);
      return [...names].sort();
    },
  };
}

const text = (file: string, body: string): TextFile => ({ file, text: body });
const ent = (over: Partial<DashEntry> = {}): DashEntry => ({
  issueKey: 'K',
  target: 'bottle',
  rule: 'python:S930',
  file: 'bottle.py',
  line: 3,
  message: 'wrong arg count',
  state: 'pr_opened',
  prUrl: null,
  prNumber: null,
  receiptPath: null,
  reason: null,
  step: null,
  sessionId: null,
  costUsd: 0,
  merged: false,
  ...over,
});
const emptyInput = (over: Partial<DashboardInput> = {}): DashboardInput => ({
  linkPrefix: '',
  ledgers: [],
  receipts: [],
  events: [],
  hold: null,
  rounds: null,
  qualifyingLive: null,
  rehearsalLogs: [],
  prOutcomes: null,
  demo: null,
  nightLog: null,
  nightJsonl: null,
  builds: [],
  agentSessions: [],
  sonar: null,
  judges: false,
  missing: [],
  ...over,
});
const session = (over: Partial<TirionSession> = {}): TirionSession => ({ file: 'runs/tirion/a.result.json', name: 'a', sessionId: null, outcome: 'completed', costUsd: null, finalText: '', ...over });

const jsonEntry = (key: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  issueKey: key,
  target: 'bottle',
  rule: 'python:S930',
  file: 'bottle.py',
  line: 3,
  message: 'wrong arg count',
  severity: 'MAJOR',
  state: 'pr_opened',
  branch: 'b',
  worktree: 'w',
  attempts: 0,
  history: [],
  ...over,
});
const ledgerJson = (...entries: Record<string, unknown>[]): string =>
  JSON.stringify({ version: 1, run: { id: 'r', budgetUsd: 1, spentUsd: 0, prsOpened: 0, maxPrs: 1 }, entries: Object.fromEntries(entries.map((e) => [e.issueKey, e])) });
const receiptJson = (key: string, verdict = 'pass', over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    schema: 'vigil.receipt/1',
    issueKey: key,
    verdict,
    checks: {
      testFailsOnBase: { ok: true },
      testPassesOnPatch: { ok: true },
      suiteNoNewFailures: { ok: true },
      diffScope: { ok: true },
      sonar: { ok: verdict === 'pass' },
    },
    oneLineDiff: '- a - b  + a + b',
    ...over,
  });

const PR7 = 'https://github.com/me/bottle/pull/7';
/** The first rehearsal: every point failed on a harness problem. */
const LIVE1 = [
  '=== kill -9 recovery rehearsal: target=bottle points=scouted worktree_created ===',
  '--- crash point: scouted',
  '  crashed as planned (exit 75); resuming',
  '  resume exit 0, run dir r1',
  'FAIL resume-after:scouted: lockfile: .work/bottle/.venv/.lock',
  '--- crash point: worktree_created',
  '  crash did not fire (exit 0) at worktree_created',
  'FAIL crash:worktree_created(exit0): lockfile: .work/bottle/.venv/.lock',
  '=== rehearsal summary ===',
  'PASS summary-line-outside-any-block',
  '',
].join('\n');
const LIVE2 = [
  '=== kill -9 recovery rehearsal: target=bottle-cand points=scouted tirion_test_started ledger_midwrite ===',
  '--- crash point: scouted',
  '  crashed as planned (exit 137); resuming',
  '  resume exit 0, run dir r2',
  'PASS resume-after:scouted',
  '--- crash point: tirion_test_started',
  '  crashed as planned (exit 75); resuming',
  '--- crash point: ledger_midwrite',
  'FAIL resume-after:ledger_midwrite: runs/ledger.json missing after recovery',
  '=== rehearsal summary ===',
  'PASS resume-after:scouted',
  '',
].join('\n');
const LIVE3 = ['--- crash point: ledger_midwrite', '  fresh run exit 0, run dir r3', 'FAIL resume-after:ledger_midwrite: no resume event', '=== rehearsal summary ===', ''].join('\n');
const LIVE4 = [
  '--- crash point: ledger_midwrite',
  '  resume exit 0, run dir r3',
  '  nothing durable yet: proving a fresh run rebuilds',
  '  fresh run exit 0, run dir r4',
  'PASS fresh-rebuild-after:ledger_midwrite',
  '=== rehearsal summary ===',
  'PASS fresh-rebuild-after:ledger_midwrite',
  '',
].join('\n');
const PR8 = 'https://github.com/me/bottle/pull/8';
const DEMO = [
  '=== Vigil deliberate kill -9 demo, 2026-12-17T05:25:47Z, target=bottle-cand ===',
  '[2/4] Starting the pipeline; it will be SIGKILLed.',
  '      pipeline killed, exit code 75 (75 = the self-kill safety exit)',
  '[4/4] Resuming. The same finding must finish with no duplicated PR.',
  'run=2026-12-17T05-25-48Z outcome=verified issue=K1 reason=pr_not_configured spentUsd=1.00 prsOpened=0',
  '=== demo finished, 2026-12-17T05:27:37Z \u2014 evidence in runs/<latest>/ ===',
  '',
].join('\n');

/** A repository with every evidence file present. */
function fullFiles(): Record<string, string> {
  return {
    'runs/ledger.a.json': ledgerJson(
      jsonEntry('K1', { pr: { number: 7, url: PR7 }, receiptPath: 'runs/r1/receipts/K1.json', tirion: { sessionId: 's1', rounds: 1, costUsd: 1 } }),
      jsonEntry('K2', { pr: { number: 8, url: 'javascript:alert(1)' }, tirion: { sessionId: null, rounds: 1, costUsd: 0.5 } }),
      jsonEntry('K3', { state: 'withheld', withheld: { reason: 'no_failing_test', step: 'test' }, tirion: { sessionId: 'sess_x', rounds: 0, costUsd: 1 } }),
    ),
    'runs/ledger.b.json': ledgerJson(
      jsonEntry('K1', { state: 'verified' }),
      jsonEntry('K4', { state: 'failed', failure: { reason: 'sonar_unavailable', step: 'verify', fromState: 'fix_ok' } }),
    ),
    'runs/ledger.rehearsal-ledger_midwrite.json': ledgerJson(jsonEntry('K1', { pr: { number: 7, url: PR7 } })),
    'runs/ledger.json': ledgerJson(jsonEntry('K9', { state: 'candidate' })),
    'runs/ledger.json.bak': 'not read',
    'runs/r1/receipts/K1.json': receiptJson('K1'),
    'runs/r1/receipts/K2.json': receiptJson('K2', 'fail'),
    'runs/r1/receipts/bad.json': '{not json',
    'runs/r1/events.jsonl': [
      JSON.stringify({ type: 'babysit.observed', issueKey: 'K1', prState: 'merged' }),
      JSON.stringify({ type: 'babysit.observed', issueKey: 'K2', prState: 'CLOSED' }),
      '{torn',
      '',
    ].join('\n'),
    'runs/r1/tirion/K3-test-1.json': JSON.stringify({ session_id: 'sess_x', outcome: { status: 'completed' }, final_text: 'a'.repeat(450) }),
    'runs/qualifying/hold.log': 'held: 5 minutes\nheld: 10 minutes\nheld: 15 minutes\n',
    'runs/qualifying/rounds.log': '--- 2026-12-17T05:00:38Z target=libtmux max-prs=2\nrun=r outcome=withheld issue=K3\n',
    'runs/qualifying-live.log': '=== qualifying run started 2026-12-17T05:00:38Z, budget $15, 6h window ===\n=== qualifying run finished 2026-12-17T11:03:14Z ===\n',
    'runs/rehearsal-live.log': LIVE1,
    'runs/rehearsal-live2.log': LIVE2,
    'runs/rehearsal-live3.log': LIVE3,
    'runs/rehearsal-live4.log': LIVE4,
    'runs/pr-outcomes.json': JSON.stringify([
      { url: PR7, state: 'MERGED', mergedAt: '2026-12-18T10:00:00Z', closedAt: null, note: 'merged after **review**' },
      { url: 'javascript:alert(1)', state: 'CLOSED', mergedAt: null, closedAt: '2026-12-19T08:30:00Z', note: 'closed by the maintainer' },
    ]),
    'runs/demo-kill-restart.log': DEMO,
    'runs/watch/night.log': '2026-12-17T05:00:00Z watch started targets=bottle\n2026-12-17T07:00:00Z watch finished stoppedBecause=deadline rounds=12 spentUsd=3.50 prsOpened=1\n',
    'runs/watch/night.jsonl': `${JSON.stringify({ type: 'watch.finished', rounds: 12, stoppedBecause: 'deadline', spentUsd: 3.5 })}\n`,
    'runs/tirion/01-plan.result.json': JSON.stringify({ session_id: 'sess_1', outcome: { status: 'completed' }, usage: { session: { estimated_usd_micros: 250000 } } }),
    'runs/tirion/02-build.result.json': JSON.stringify({ session_id: 'sess_2', outcome: { status: 'completed' }, usage: { turn: { estimated_usd_micros: 500000 } } }),
    'runs/tirion/03-failed.result.json': JSON.stringify({ outcome: { status: 'failed' } }),
    'runs/tirion/01-plan.stdout.txt': 'ignored',
    'sonar-project.properties': 'sonar.organization=my-org\nsonar.projectKey=my_vigil\nsonar.token=TOPSECRETTOKEN1\n',
    '.github/workflows/sonar.yml': 'name: sonar',
    'docs/JUDGES.md': '# judges',
  };
}

const h2s = (html: string): string[] => [...html.matchAll(/<h2>(.*?)<\/h2>/g)].map((m) => m[1] as string);
const HEADINGS = ['Night at a glance', 'Pull requests', 'Needs a human', 'The six-hour run', 'Pull the plug', 'Watch log', 'Built by Tirion', 'Evidence'];
const section = (html: string, id: string): string => {
  const start = html.indexOf(`<section id="${id}">`);
  return html.slice(start, html.indexOf('</section>', start));
};
const counterValue = (html: string, label: string): string => (new RegExp(`<span>${label}</span><i></i><b>([^<]*)</b>`).exec(html)?.[1] ?? 'missing');

test('an empty repository renders every section in order and lists all missing evidence', () => {
  const html = buildDashboard(loadDashboardInput(ROOT, memFs({})));
  assert.deepEqual(h2s(html), HEADINGS);
  assert.match(html, /<p class="headline">0 fixes verified by receipt, 0 findings withheld, 0 crashes survived\.<\/p>/);
  assert.match(html, /Merge is off by default/);
  assert.match(html, /only on the operator's own fork/);
  for (const f of ['runs/ledger.*.json', 'runs/*/receipts/*.json', 'runs/*/events.jsonl', 'runs/qualifying/hold.log', 'runs/qualifying/rounds.log', 'runs/rehearsal-live.log', 'runs/rehearsal-live2.log', 'runs/rehearsal-live3.log', 'runs/rehearsal-live4.log', 'runs/pr-outcomes.json', 'runs/demo-kill-restart.log', 'runs/watch/night.log', 'runs/watch/night.jsonl', 'runs/tirion/*.result.json', 'sonar-project.properties', 'docs/JUDGES.md']) {
    assert.ok(section(html, 'evidence').includes(`<code>${f}</code>`), `${f} is listed as not found`);
  }
  assert.equal(counterValue(html, 'Longest unattended run'), 'n/a');
  assert.equal(counterValue(html, 'Merged'), 'n/a');
  assert.equal(counterValue(html, 'Closed after review'), 'n/a');
  for (const msg of ['No pull requests are recorded.', 'Nothing needs a person.', 'No hold log was found.', 'No crash-point rehearsal was found.', 'No kill-and-restart demo transcript was found.', 'No watch log was found.', 'No Tirion session files were found.', 'No Sonar project file was found.']) {
    assert.ok(html.includes(msg), msg);
  }
});

test('counters and the headline are computed from the evidence', () => {
  const html = buildDashboard(loadDashboardInput(ROOT, memFs(fullFiles())));
  assert.deepEqual(h2s(html), HEADINGS);
  assert.match(html, /<p class="headline">1 fix merged, 1 closed after review, 2 findings withheld, 2 crashes survived\.<\/p>/);
  assert.equal(counterValue(html, 'Findings examined'), '4'); // K9 lives only in the live ledger.json, which is not a snapshot
  assert.equal(counterValue(html, 'Verified by receipt'), '2');
  assert.equal(counterValue(html, 'Pull requests opened'), '2');
  assert.equal(counterValue(html, 'Merged'), '1');
  assert.equal(counterValue(html, 'Closed after review'), '1');
  assert.equal(counterValue(html, 'Withheld'), '2');
  assert.equal(counterValue(html, 'Longest unattended run'), '6h 02m');
  assert.equal(counterValue(html, 'Crash points rehearsed'), '2 of 4 clean', 'distinct points across all four logs, verified count first');
  assert.equal(counterValue(html, 'Total recorded spend'), '$3.25');
  assert.match(html, /\$0\.75 building Vigil with Tirion plus \$2\.50 across the findings/);
  assert.match(section(html, 'glance'), /runs\/ledger\.\*\.json<\/code> \(3 files\)/);
});

test('pull request cards show repo, number, rule, file, the five checks, the diff and recorded notes only', () => {
  const html = buildDashboard(loadDashboardInput(ROOT, memFs(fullFiles())));
  const prs = section(html, 'prs');
  assert.equal(prs.match(/<article class="card">/g)?.length, 2);
  assert.ok(prs.includes(`<a href="${PR7}" rel="noopener noreferrer">me/bottle #7</a>`));
  assert.ok(prs.includes('bottle #8'), 'a PR whose URL is not allowed shows the target name and number');
  assert.ok(!prs.includes('javascript:'));
  assert.equal(prs.match(/class="badge pass"/g)?.length, 10, 'five passing checks on K1 and four on K2, plus the merged badge');
  assert.equal(prs.match(/class="badge fail"/g)?.length, 1);
  assert.match(prs, /testFailsOnBase: pass/);
  assert.match(prs, /One-line diff: <code>- a - b {2}\+ a \+ b<\/code>/);
  assert.match(prs, /<code>python:S930<\/code> in <code>bottle\.py:3<\/code>/);
  assert.match(prs, /<span class="badge pass">Merged 2026-12-18<\/span>/);
  assert.match(prs, /<span class="chip">Closed 2026-12-19<\/span>/);
  assert.ok(prs.includes('merged after **review**'), 'the outcome note is shown as recorded, escaped');
  assert.ok(prs.includes('closed by the maintainer'));
  assert.ok(!prs.includes('outcome not recorded'));
  assert.ok(!prs.includes('Merged by hand'), 'the outcomes file wins over events');
});

test('without pr-outcomes.json a card says the outcome is not recorded, unless the ledger or the events record one', () => {
  const plain = ent({ issueKey: 'P', prUrl: PR7, prNumber: 7 });
  const html = buildDashboard(emptyInput({ ledgers: [{ file: 'runs/ledger.a.json', entries: [plain] }] }));
  assert.match(section(html, 'prs'), /<span class="chip state">outcome not recorded<\/span>/);
  assert.ok(!/Merged|Closed/.test(section(html, 'prs')));
  assert.match(html, /<p class="headline">1 fix verified by receipt, 0 findings withheld, 0 crashes survived\.<\/p>/);
  assert.ok(!html.includes('proven'), 'the word proven is gone');
  assert.equal(counterValue(html, 'Merged'), 'n/a');
  assert.equal(prNote(plain, []), null);
  const byVigil = { state: 'MERGED', text: 'Merged (recorded by Vigil)' };
  assert.deepEqual(prNote(ent({ merged: true }), []), byVigil);
  const ev = (...events: Record<string, unknown>[]) => [{ file: 'runs/x/events.jsonl', events }];
  assert.deepEqual(prNote(plain, ev({ type: 'merge.done', issueKey: 'P' })), byVigil);
  assert.equal(prNote(plain, ev({ type: 'babysit.observed', issueKey: 'P', prState: 'open' })), null);
  assert.equal(prNote(plain, ev({ type: 'babysit.observed', issueKey: 'other', prState: 'closed' })), null);
  assert.deepEqual(prNote(plain, ev({ type: 'babysit.observed', issueKey: 'P', prState: 'Closed' })), { state: 'CLOSED', text: 'Closed' });
  assert.deepEqual(prNote(plain, ev({ type: 'babysit.observed', issueKey: 'P', prState: 'merged' })), { state: 'MERGED', text: 'Merged by hand' });
  assert.deepEqual(prNote(ent({ merged: true }), ev({ type: 'babysit.observed', issueKey: 'K', prState: 'merged' })), byVigil);
  const fromEvents = buildDashboard(emptyInput({ ledgers: [{ file: 'l', entries: [plain] }], events: ev({ type: 'babysit.observed', issueKey: 'P', prState: 'merged' }) }));
  assert.match(section(fromEvents, 'prs'), /<span class="badge pass">Merged by hand<\/span>/);
  assert.match(fromEvents, /<p class="headline">1 fix merged, 0 closed after review,/);
});

test('only plain github.com pull request URLs become links', () => {
  const cases: [string, boolean][] = [
    [PR7, true],
    ['https://github.com/a-b/c.d_e/pull/12', true],
    ['http://github.com/a/b/pull/1', false],
    ['https://github.com/a/b/pull/1/files', false],
    ['https://github.com/a/b/pull/1?x=1', false],
    ['https://github.com/a/b/pull/x', false],
    ['https://github.com.evil.test/a/b/pull/1', false],
    ['https://evil.test/https://github.com/a/b/pull/1', false],
    ['https://github.com/a/b/issues/1', false],
    ['javascript:alert(1)', false],
    ['https://github.com/a"onmouseover="x/b/pull/1', false],
  ];
  for (const [url, linked] of cases) {
    const html = buildDashboard(emptyInput({ ledgers: [{ file: 'runs/ledger.a.json', entries: [ent({ prUrl: url, prNumber: 1 })] }] }));
    const hrefs = [...section(html, 'prs').matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    assert.deepEqual(hrefs, linked ? [url] : [], url);
  }
});

test('needs a human: plain-language reason, a capped escaped quote and what a person can do', () => {
  const html = buildDashboard(loadDashboardInput(ROOT, memFs(fullFiles())));
  const human = section(html, 'human');
  assert.equal(human.match(/<article class="card human">/g)?.length, 2);
  assert.match(human, /could not write a test that fails on the unfixed code/);
  assert.match(human, /<span class="chip">no_failing_test<\/span> <span class="chip state">at test<\/span>/);
  assert.match(human, /Sonar could not be reached/);
  assert.equal(human.match(/What a person can do:/g)?.length, 2);
  const quote = /<blockquote>(.*?)<\/blockquote>/s.exec(human)?.[1] as string;
  assert.equal(quote, `${'a'.repeat(400)}\u2026`);
  assert.equal(human.match(/<blockquote>/g)?.length, 1, 'K4 has no agent session');
});

test('the six-hour run: one tick per held line, start, end, count and the supervision note', () => {
  const html = buildDashboard(loadDashboardInput(ROOT, memFs(fullFiles())));
  const run = section(html, 'run');
  assert.equal(run.match(/<i style="--i:\d+"><\/i>/g)?.length, 3);
  assert.match(run, /3 ticks held\. Started 2026-12-17T05:00:38Z, ended 2026-12-17T11:03:14Z, longest unattended window 6h 02m\. Pipeline rounds logged: 1\./);
  assert.match(run, /supervision only/);
  const busy = buildDashboard(emptyInput({ hold: text('runs/qualifying/hold.log', 'held: 5 minutes\nrun=x outcome=withheld\n') }));
  assert.ok(!section(busy, 'run').includes('supervision only'));
  const many = buildDashboard(emptyInput({ hold: text('runs/qualifying/hold.log', Array.from({ length: 1600 }, (_, i) => `held: ${i + 1} minutes`).join('\n')) }));
  assert.equal(section(many, 'run').match(/<i style=/g)?.length, 1500);
  assert.match(section(many, 'run'), /100 more ticks not drawn/);
  const one = buildDashboard(emptyInput({ hold: text('h', 'held: 1 minute\n') }));
  assert.match(section(one, 'run'), /1 tick held\. Started not recorded, ended not recorded, longest unattended window 0h 01m/);
});

test('pull the plug: every distinct kill point with the result of its latest block, and the demo timeline', () => {
  const html = buildDashboard(loadDashboardInput(ROOT, memFs(fullFiles())));
  const plug = section(html, 'plug');
  const names = [...plug.matchAll(/<tr><td><code>(\w+)<\/code>/g)].map((m) => m[1]);
  assert.deepEqual(names, ['scouted', 'worktree_created', 'tirion_test_started', 'ledger_midwrite'], 'distinct points in order of first appearance');
  // scouted failed in the first log and passed in the second: the later block wins.
  assert.match(plug, /<td><code>scouted<\/code><\/td><td><span class="badge pass">PASS<\/span><br><span class="muted src">earlier runs: FAIL<\/span><\/td><td>exit 137<\/td><td>yes<\/td><td><a href="runs\/rehearsal-live2\.log">runs\/rehearsal-live2\.log<\/a><\/td><td>no ledger<\/td>/);
  // never rerun: still the harness failure, with its reason.
  assert.match(plug, /<td><code>worktree_created<\/code><\/td><td><span class="badge fail">FAIL<\/span><br><span class="muted src">lockfile: \.work\/bottle\/\.venv\/\.lock<\/span><\/td><td>not recorded<\/td><td>not recorded<\/td><td><a href="runs\/rehearsal-live\.log">/);
  assert.match(plug, /<td><code>tirion_test_started<\/code><\/td><td><span class="chip state">no result recorded<\/span><\/td><td>exit 75<\/td>/);
  // failed in two logs, passed in the fourth.
  assert.match(plug, /<td><code>ledger_midwrite<\/code><\/td><td><span class="badge pass">PASS<\/span><br><span class="muted src">earlier runs: FAIL, FAIL<\/span><\/td><td>not recorded<\/td><td>yes<\/td><td><a href="runs\/rehearsal-live4\.log">runs\/rehearsal-live4\.log<\/a><\/td><td>pr_opened<\/td>/);
  assert.ok(!plug.includes('summary-line-outside-any-block'), 'PASS lines after a === line belong to no block');
  assert.match(plug, /4 distinct kill points/);
  assert.match(plug, /runs\/rehearsal-live\*\.log<\/code> \(4 files\)/);
  assert.match(plug, /<li>Start: 2026-12-17T05:25:47Z<\/li>/);
  assert.match(plug, /<li class="kill">Kill: exit code 75<\/li>/);
  assert.match(plug, /<li>Resume: yes<\/li>/);
  assert.match(plug, /<li class="ok">Verified: yes \(verified\) at 2026-12-17T05:27:37Z<\/li>/);
});

test('rehearsal and demo parsing cover partial and repeated logs', () => {
  const points = parseRehearsal([text('a.log', '--- crash point: a\n--- crash point: a\n  fresh run exit 0, run dir x\nPASS ok\n=== end\nFAIL ignored: outside any block\n')], []);
  assert.deepEqual(points, [{ name: 'a', status: 'PASS', file: 'a.log', exitCode: null, resumed: true, detail: null, earlier: ['none'], ledgerStates: [] }]);
  assert.deepEqual(parseRehearsal([text('x', 'no blocks here')], []), []);
  assert.deepEqual(parseRehearsal([], []), []);
  const [mixed] = parseRehearsal([text('m.log', '--- crash point: m\nPASS one\nFAIL two: first reason\nFAIL three: second reason\nPASS four\n--- crash point: bare\nFAIL\nFAIL just-a-name\n')], []);
  assert.deepEqual([mixed?.status, mixed?.detail], ['FAIL', 'first reason'], 'one FAIL line makes the block FAIL; the first reason is kept');
  const [, bare] = parseRehearsal([text('m.log', '--- crash point: m\n--- crash point: bare\nFAIL\nFAIL just-a-name\n')], []);
  assert.equal(bare?.detail, 'just-a-name');
  assert.deepEqual(parseDemo(''), { startedAt: null, killed: null, resumed: false, outcome: null, finishedAt: null });
  const early = parseDemo('run=x outcome=verified\n');
  assert.equal(early.outcome, null, 'an outcome before the resume line is not the resumed run');
  const html = buildDashboard(emptyInput({ demo: text('runs/demo-kill-restart.log', '=== x demo, T1, y\n[4/4] Resuming\nrun=r outcome=withheld\n') }));
  assert.match(section(html, 'plug'), /<li class="">Verified: withheld<\/li>/);
  const none = buildDashboard(emptyInput({ demo: text('d', 'nothing useful') }));
  assert.match(section(none, 'plug'), /Start: not recorded.*Kill: not recorded.*Resume: not recorded.*Verified: not recorded/s);
});

test('watch log: first and last lines, rounds, stop reason and spend', () => {
  const html = buildDashboard(loadDashboardInput(ROOT, memFs(fullFiles())));
  const watch = section(html, 'watch');
  assert.match(watch, /Rounds: 12\. Stop reason: deadline\. Spend: \$3\.50\./);
  assert.match(watch, /<pre>2026-12-17T05:00:00Z watch started targets=bottle<\/pre>/);
  assert.match(watch, /<pre>2026-12-17T07:00:00Z watch finished stoppedBecause=deadline rounds=12 spentUsd=3\.50 prsOpened=1<\/pre>/);
  const log = text('runs/watch/night.log', 'a watch started\nb watch finished stoppedBecause="STOP file" rounds=3 spentUsd=1.25\n');
  assert.deepEqual(analyzeWatch(log, null), { firstLine: 'a watch started', lastLine: 'b watch finished stoppedBecause="STOP file" rounds=3 spentUsd=1.25', rounds: 3, stoppedBecause: 'STOP file', spentUsd: 1.25 });
  assert.deepEqual(analyzeWatch(text('l', 'only a watch finished line\n'), null), { firstLine: 'only a watch finished line', lastLine: 'only a watch finished line', rounds: null, stoppedBecause: null, spentUsd: null });
  assert.deepEqual(analyzeWatch(text('l', 'x watch finished rounds=abc spentUsd=zz\n'), null).rounds, null);
  assert.deepEqual(analyzeWatch(null, { file: 'j', events: [{ type: 'watch.started' }] }), { firstLine: null, lastLine: null, rounds: null, stoppedBecause: null, spentUsd: null });
  const noStats = buildDashboard(emptyInput({ nightJsonl: { file: 'j', events: [] } }));
  assert.match(section(noStats, 'watch'), /Rounds: not recorded\. Stop reason: not recorded\. Spend: not recorded\./);
  assert.ok(!section(noStats, 'watch').includes('<pre>'));
});

test('built by Tirion: a table of the sessions with outcome, cost and the total', () => {
  const html = buildDashboard(loadDashboardInput(ROOT, memFs(fullFiles())));
  const built = section(html, 'built');
  assert.match(built, /<td>01-plan<\/td><td>completed<\/td><td class="num">\$0\.25<\/td>/);
  assert.match(built, /<td>02-build<\/td><td>completed<\/td><td class="num">\$0\.50<\/td>/);
  assert.match(built, /<td>03-failed<\/td><td>failed<\/td><td class="num">n\/a<\/td>/);
  assert.match(built, /<b>Total<\/b><\/td><td>3 sessions<\/td><td class="num"><b>\$0\.75<\/b>/);
  assert.ok(!built.includes('stdout'), 'only *.result.json files are sessions');
});

test('evidence: relative links, the Sonar key only, and what was not found', () => {
  const html = buildDashboard(loadDashboardInput(ROOT, memFs(fullFiles())));
  const ev = section(html, 'evidence');
  assert.match(ev, /<a href="runs\/ledger\.a\.json">runs\/ledger\.a\.json<\/a>/);
  assert.match(ev, /<a href="docs\/JUDGES\.md">docs\/JUDGES\.md<\/a>/);
  assert.match(ev, /<a href="runs\/qualifying\/hold\.log">/);
  assert.match(ev, /Sonar project: my_vigil \(organization my-org\)\. Quality gate: checked in CI by \.github\/workflows\/sonar\.yml\./);
  assert.ok(!html.includes('TOPSECRETTOKEN1'), 'the Sonar token line is never read');
  assert.match(ev, /runs\/r1\/receipts\/bad\.json \(invalid\)/);
  const noGate = buildDashboard(emptyInput({ sonar: { file: 'sonar-project.properties', projectKey: null, organization: null, gateWorkflow: false } }));
  assert.match(noGate, /Sonar project: not recorded\. Quality gate: no CI workflow was found\./);
  assert.match(buildDashboard(emptyInput()), /Evidence not found/);
});

const HOSTILE = `<script>alert("x")&'y'</script><img src=x onerror=alert(1)>`;
const ESCAPED = '&lt;script&gt;alert(&quot;x&quot;)&amp;&#39;y&#39;&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;';

function hostileInput(): DashboardInput {
  const h = (label: string): string => `${label}${HOSTILE}`;
  const base = {
    target: h('target'),
    rule: h('rule'),
    file: h('file'),
    message: h('message'),
    issueKey: h('key'),
    receiptPath: null,
  };
  const pr = ent({ ...base, issueKey: h('pr'), prUrl: h('url'), prNumber: 5, sessionId: h('sess'), costUsd: 0.25 });
  const lost = ent({ ...base, issueKey: h('lost'), state: 'withheld', reason: h('reason'), step: h('step'), sessionId: h('sess') });
  const receipt: DashReceipt = { file: h('receipt'), issueKey: pr.issueKey, verdict: 'pass', checks: { testFailsOnBase: true, testPassesOnPatch: true, suiteNoNewFailures: false, diffScope: true, sonar: true }, oneLineDiff: h('diff') };
  return emptyInput({
    ledgers: [{ file: h('runs/ledger.'), entries: [pr, lost] }],
    receipts: [receipt],
    events: [{ file: h('events'), events: [{ type: 'babysit.observed', issueKey: pr.issueKey, prState: 'closed' }] }],
    hold: text(h('hold'), `held: 1 minutes\n${HOSTILE}\n`),
    rounds: text(h('rounds'), h('--- start')),
    qualifyingLive: text(h('live'), `run started ${HOSTILE.replace(/\s/g, '')}, run finished ${HOSTILE.replace(/\s/g, '')}`),
    rehearsalLogs: [text(h('rehearsal'), `--- crash point: ${HOSTILE}\n  crashed as planned (exit 1)\n  resume exit 0\nFAIL x: ${HOSTILE}\n--- crash point: later\nPASS ${HOSTILE}\n`)],
    prOutcomes: [{ url: h('url'), state: 'CLOSED', mergedAt: null, closedAt: h('closed'), note: h('note') }],
    demo: text(h('demo'), `=== demo, ${HOSTILE.replace(/[\s,]/g, '')}, t\n[4/4] Resuming\nrun=x outcome=weird\n=== demo finished, ${HOSTILE.replace(/\s/g, '')}\n`),
    nightLog: text(h('night.log'), `${HOSTILE} first\n${HOSTILE} watch finished stoppedBecause=${JSON.stringify(HOSTILE)}\n`),
    nightJsonl: { file: h('night'), events: [{ type: 'watch.finished', stoppedBecause: HOSTILE, rounds: 1, spentUsd: 1 }] },
    builds: [session({ file: h('runs/tirion/x'), name: h('name'), outcome: h('outcome'), sessionId: h('sess'), costUsd: 1, finalText: HOSTILE })],
    agentSessions: [session({ file: h('runs/a/tirion/y'), name: h('agent'), sessionId: h('sess'), finalText: HOSTILE })],
    sonar: { file: 'sonar-project.properties', projectKey: h('key'), organization: h('org'), gateWorkflow: true },
    judges: true,
    missing: [h('missing')],
  });
}

test('hostile strings in every text field are escaped and never become markup', () => {
  const html = buildDashboard(hostileInput());
  assert.ok(!html.includes('<script'), 'no script tag');
  assert.ok(!html.includes('<img'), 'no img tag');
  assert.ok(html.includes(ESCAPED), 'the text is shown, escaped');
  assert.ok(!/<[a-z][^>]*\son\w+=/i.test(html), 'no event handler attribute');
  assert.ok(!/<[a-z][^>]*\ssrc=/i.test(html), 'no src attribute');
  for (const [, href] of html.matchAll(/href="([^"]*)"/g)) assert.match(href as string, /^(?:#[a-z-]*|docs\/JUDGES\.md|runs\/pr-outcomes\.json)$/, 'only in-page links and the fixed evidence links: hostile URLs and file names are not linked');
  assert.equal(html.match(/<script/g), null);
});

test('hostile strings from real files are escaped too', () => {
  const files = fullFiles();
  files['runs/ledger.hostile.json'] = ledgerJson(jsonEntry(HOSTILE, { rule: HOSTILE, file: HOSTILE, message: HOSTILE, target: HOSTILE, state: 'withheld', withheld: { reason: HOSTILE, step: HOSTILE } }));
  files['runs/tirion/04-hostile.result.json'] = JSON.stringify({ session_id: HOSTILE, outcome: { status: HOSTILE }, final_text: HOSTILE });
  files['runs/qualifying/hold.log'] = `${HOSTILE}\nheld: 1 minutes\n`;
  files['runs/watch/night.log'] = `${HOSTILE}\n`;
  files['sonar-project.properties'] = `sonar.projectKey=${HOSTILE}\n`;
  const html = buildDashboard(loadDashboardInput(ROOT, memFs(files)));
  assert.ok(!html.includes('<script') && !html.includes('<img'));
  assert.ok(html.includes(ESCAPED));
});

test('the output is deterministic whatever the order of the input', () => {
  const a = buildDashboard(loadDashboardInput(ROOT, memFs(fullFiles())));
  const b = buildDashboard(loadDashboardInput(ROOT, memFs(fullFiles())));
  assert.equal(a, b);
  const input = loadDashboardInput(ROOT, memFs(fullFiles()));
  const shuffled: DashboardInput = { ...input, ledgers: [...input.ledgers].reverse(), builds: [...input.builds].reverse(), receipts: [...input.receipts].reverse() };
  shuffled.ledgers = shuffled.ledgers.map((l) => ({ ...l, entries: [...l.entries].reverse() }));
  assert.equal(buildDashboard(shuffled), a);
  assert.ok(!/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/.test(a), 'no wall-clock timestamp is stamped on the page');
});

test('the page has no scripts, no external requests and keeps the strict CSP', () => {
  const pages = [buildDashboard(loadDashboardInput(ROOT, memFs(fullFiles()))), buildDashboard(emptyInput()), buildDashboard(hostileInput())];
  for (const html of pages) {
    assert.ok(!html.includes('<script'));
    assert.ok(!html.includes('http://'));
    assert.ok(!/<[a-z][^>]*\ssrc=/i.test(html));
    assert.ok(!/@import|url\(|<link|<iframe|<form|javascript:/i.test(html));
    for (const [url] of html.matchAll(/https:\/\/[^"'\s<]+/g)) assert.match(url, /^https:\/\/github\.com\//, 'the only absolute URLs are pull request links');
    assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`));
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  }
});

test('the dawn styling: sticky bar, thermal receipt, stamps, motion switched off, print and narrow screens', () => {
  const html = buildDashboard(emptyInput());
  assert.match(html, /nav\.top\{position:sticky/);
  assert.doesNotMatch(html, /class="rain"|class="live"/);
  assert.match(html, /class="receipt"/);
  assert.match(html, /@keyframes feed/);
  assert.match(html, /@media \(prefers-reduced-motion:reduce\)\{\n\*,\*::before,\*::after\{animation:none!important/);
  assert.match(html, /@media print/);
  assert.match(html, /@media \(max-width:600px\)/);
  assert.ok(!/font-family:[^;}]*(googleapis|woff)/i.test(html));
  for (const id of ['glance', 'prs', 'human', 'run', 'plug', 'watch', 'built', 'evidence']) assert.ok(html.includes(`<a href="#${id}">`) && html.includes(`<section id="${id}">`), id);
});

test('missing, unreadable and malformed files are skipped and listed, never a crash', () => {
  const files = fullFiles();
  files['runs/ledger.broken.json'] = '{nope';
  files['runs/ledger.noentries.json'] = JSON.stringify({ version: 1 });
  files['runs/ledger.junk.json'] = JSON.stringify({ entries: { a: 1, b: { issueKey: 5 }, c: { issueKey: 'OK', line: 'x', pr: 3, withheld: 'no', tirion: [], merge: { sha: 7 } } } });
  files['runs/r1/receipts/other.json'] = JSON.stringify({ schema: 'other' });
  files['runs/r1/receipts/odd.json'] = JSON.stringify({ schema: 'vigil.receipt/1', checks: [] });
  files['runs/tirion/05-array.result.json'] = '[1]';
  const unreadable = memFs(files);
  const fs: DashboardFs = { list: unreadable.list, read: (p) => (p.endsWith('hold.log') ? null : unreadable.read(p)) };
  const input = loadDashboardInput(ROOT, fs);
  assert.equal(input.hold, null);
  for (const m of ['runs/ledger.broken.json (invalid)', 'runs/ledger.noentries.json (invalid)', 'runs/r1/receipts/other.json (invalid)', 'runs/tirion/05-array.result.json (invalid)', 'runs/qualifying/hold.log']) {
    assert.ok(input.missing.includes(m), m);
  }
  const junk = input.ledgers.find((l) => l.file === 'runs/ledger.junk.json');
  assert.deepEqual(junk?.entries.map((e) => [e.issueKey, e.line, e.prUrl, e.reason, e.costUsd, e.merged]), [['OK', null, null, null, 0, false]]);
  assert.equal(input.receipts.find((r) => r.file.endsWith('odd.json'))?.verdict, 'unknown');
  const html = buildDashboard(input);
  assert.deepEqual(h2s(html), HEADINGS);
  assert.match(html, /<p class="muted">No hold log was found\.<\/p>/);
  const names = new Set(input.missing);
  assert.equal(names.size, input.missing.length, 'nothing is listed twice');
});

test('the real file system: reads a repository, tolerates a missing root and writes atomically', () => {
  const missing = loadDashboardInput(join(tmp, 'nowhere'));
  assert.equal(missing.ledgers.length, 0);
  assert.ok(missing.missing.includes('docs/JUDGES.md'));
  assert.equal(nodeFs.read(join(tmp, 'nowhere', 'x')), null);
  assert.deepEqual(nodeFs.list(join(tmp, 'nowhere')), []);

  const root = join(tmp, 'repo');
  mkdirSync(join(root, 'runs'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'runs', 'ledger.a.json'), ledgerJson(jsonEntry('K1', { pr: { number: 7, url: PR7 } })));
  writeFileSync(join(root, 'runs', 'ledger.z.json'), ledgerJson(jsonEntry('K2', { state: 'withheld', withheld: { reason: 'fix_failed', step: 'fix' } })));
  writeFileSync(join(root, 'docs', 'JUDGES.md'), '# j');
  assert.deepEqual(nodeFs.list(join(root, 'runs')), ['ledger.a.json', 'ledger.z.json']);

  const sameDir = join(root, 'dashboard.html');
  assert.equal(writeDashboard({ root, outFile: sameDir }), sameDir);
  const html = readFileSync(sameDir, 'utf8');
  assert.match(html, /<a href="runs\/ledger\.a\.json">/);
  assert.match(html, /<a href="docs\/JUDGES\.md">/);
  assert.equal(html, buildDashboard(loadDashboardInput(root)));

  const below = join(root, 'out', 'deep', 'dashboard.html');
  writeDashboard({ root, outFile: below });
  assert.match(readFileSync(below, 'utf8'), /<a href="\.\.\/\.\.\/runs\/ledger\.a\.json">/);
  const elsewhere = join(tmp, 'elsewhere', 'dashboard.html');
  writeDashboard({ root, outFile: elsewhere });
  assert.match(readFileSync(elsewhere, 'utf8'), /<a href="runs\/ledger\.a\.json">/);
  assert.deepEqual(readdirSync(root).filter((f) => f.endsWith('.tmp')), [], 'no temp file is left behind');
});

test('a failed write leaves no temp file and rethrows', () => {
  const root = join(tmp, 'blocked');
  mkdirSync(join(root, 'dashboard.html'), { recursive: true }); // a directory where the file should go
  assert.throws(() => writeDashboard({ root, outFile: join(root, 'dashboard.html') }));
  assert.deepEqual(readdirSync(root).filter((f) => f.endsWith('.tmp')), []);
});

test('a secret-looking string refuses the write and nothing is written', () => {
  const credential = [`Bearer ${'abcdef'.repeat(3)}`, 'ghp_abcdefABCDEF0123456789', 'gk1.abc.def'];
  for (const secret of credential) {
    const outFile = join(tmp, `refused-${credential.indexOf(secret)}`, 'dashboard.html');
    const fs = memFs({ ...fullFiles(), 'runs/ledger.a.json': ledgerJson(jsonEntry('KX', { state: 'withheld', rule: `leaked ${secret}`, withheld: { reason: 'fix_failed', step: 'fix' } })) });
    assert.throws(() => writeDashboard({ root: ROOT, outFile, fs }), /refusing to write: output contains a credential-shaped string/);
    assert.equal(existsSync(outFile), false);
  }
  const outFile = join(tmp, 'refused-env', 'dashboard.html');
  const fs = memFs({ ...fullFiles(), 'runs/watch/night.log': 'line with s3cr3t-value-123 inside\n' });
  assert.throws(() => writeDashboard({ root: ROOT, outFile, fs, env: { SONAR_TOKEN: 's3cr3t-value-123' } }), (err: Error) => /output contains a secret value/.test(err.message) && !err.message.includes('s3cr3t'));
  assert.equal(existsSync(outFile), false);
  // The same repository without the secret writes fine.
  assert.equal(writeDashboard({ root: ROOT, outFile, fs: memFs(fullFiles()), env: { SONAR_TOKEN: 's3cr3t-value-123' } }), outFile);
  assert.equal(existsSync(outFile), true);
});

test('mergeEntries keeps the furthest-progressed entry and the first on a tie', () => {
  const snap = (file: string, ...entries: DashEntry[]) => ({ file, entries });
  const merged = mergeEntries([
    snap('runs/ledger.b.json', ent({ issueKey: 'A', state: 'withheld', rule: 'second' }), ent({ issueKey: 'B', state: 'verified' }), ent({ issueKey: 'C', state: 'mystery' })),
    snap('runs/ledger.a.json', ent({ issueKey: 'A', state: 'withheld', rule: 'first' }), ent({ issueKey: 'B', state: 'pr_opened' }), ent({ issueKey: 'C', state: 'skipped' })),
  ]);
  assert.deepEqual(merged.map((e) => [e.issueKey, e.state, e.rule === 'first' || e.rule === 'python:S930']), [['A', 'withheld', true], ['B', 'pr_opened', true], ['C', 'skipped', true]]);
  assert.equal(merged.find((e) => e.issueKey === 'A')?.rule, 'first');
});

test('helpers: minutes, counters, headline, reasons, quotes and receipts', () => {
  assert.equal(formatMinutes(null), 'n/a');
  assert.equal(formatMinutes(362), '6h 02m');
  assert.equal(formatMinutes(0), '0h 00m');
  assert.equal(headline({ ...computeCounters([], [], null, []), verified: 1, withheld: 1, crashSurvived: 1 }), '1 fix verified by receipt, 1 finding withheld, 1 crash survived.');
  assert.equal(headline({ ...computeCounters([], [], null, []), verified: 5, merged: 2, closed: 1, withheld: 3, crashSurvived: 1 }), '2 fixes merged, 1 closed after review, 3 findings withheld, 1 crash survived.');
  assert.equal(headline({ ...computeCounters([], [], null, []), merged: 1, closed: 0 }), '1 fix merged, 0 closed after review, 0 findings withheld, 0 crashes survived.');
  assert.deepEqual(computeCounters([ent({ state: 'skipped', costUsd: 0.1 }), ent({ issueKey: 'L', state: 'candidate', costUsd: 0.2 })], [], null, [session({ costUsd: 0.3 })]), {
    examined: 2, verified: 0, prs: 0, merged: null, closed: null, withheld: 0, longestMinutes: null, crashPoints: 0, crashSurvived: 0, buildUsd: 0.3, runUsd: 0.3, totalUsd: 0.6,
  });
  assert.equal(reasonText('fix_failed')[0], 'The agent could not produce a working fix within its rounds.');
  assert.match(reasonText('something_new')[0], /no plain-language note/);
  assert.equal(reasonText(null), reasonText('something_new'));
  for (const r of ['no_failing_test', 'fix_not_effective', 'regression', 'diff_scope', 'sonar_check_failed', 'sonar_timeout', 'flaky', 'verification_failed', 'branch_has_commits', 'unexpected_commits', 'out_of_scope', 'test_passes_without_fix', 'fix_failed', 'no_passing_receipt', 'branch_head_mismatch', 'sonar_unavailable', 'infrastructure_error']) {
    assert.notEqual(reasonText(r), reasonText('something_new'), r);
  }
  const e = ent({ issueKey: 'Q', sessionId: 's9' });
  assert.equal(explanationFor(e, []), null);
  assert.equal(explanationFor(e, [session({ sessionId: 's9', finalText: '   ' })]), null);
  assert.equal(explanationFor(e, [session({ sessionId: 'other', name: 'Z-fix', finalText: 'nope' })]), null);
  assert.equal(explanationFor(e, [session({ file: 'a', sessionId: 's9', finalText: ' early ' }), session({ file: 'b', name: 'Q-fix-1', finalText: 'late' })]), 'late');
  assert.equal(explanationFor(ent({ issueKey: 'Q' }), [session({ sessionId: null, finalText: 'x' })]), null, 'a null session id never matches');
  const r = (file: string, issueKey: string, verdict: string): DashReceipt => ({ file, issueKey, verdict, checks: { testFailsOnBase: true, testPassesOnPatch: true, suiteNoNewFailures: true, diffScope: true, sonar: true }, oneLineDiff: '' });
  const receipts = [r('runs/b.json', 'Q', 'pass'), r('runs/a.json', 'Q', 'fail')];
  assert.equal(receiptFor(ent({ issueKey: 'Q', receiptPath: 'runs/a.json' }), receipts)?.file, 'runs/a.json');
  assert.equal(receiptFor(ent({ issueKey: 'Q', receiptPath: 'runs/none.json' }), receipts)?.file, 'runs/b.json');
  assert.equal(receiptFor(ent({ issueKey: 'Q' }), [receipts[1] as DashReceipt])?.file, 'runs/a.json');
  assert.equal(receiptFor(ent({ issueKey: 'nobody' }), receipts), null);
  const html = buildDashboard(emptyInput({ ledgers: [{ file: 'l', entries: [ent({ prNumber: 4 })] }] }));
  assert.match(section(html, 'prs'), /no receipt found/);
  assert.match(section(html, 'prs'), /bottle #4/);
});

test('analyzeHold handles logs without timestamps or ticks', () => {
  const bare = analyzeHold(text('h', 'held: 5 minutes\nheld: 11 minutes\n'), null, null);
  assert.deepEqual(bare, { ticks: 2, firstMinute: 5, lastMinute: 11, supervisionOnly: true, start: null, end: null, rounds: 0, minutes: 11 });
  const empty = analyzeHold(text('h', ''), text('r', 'no rounds here'), text('l', 'nothing'));
  assert.deepEqual(empty, { ticks: 0, firstMinute: null, lastMinute: null, supervisionOnly: true, start: null, end: null, rounds: 0, minutes: null });
  const liveOnly = analyzeHold(text('h', 'held: 1 minute'), null, text('l', 'run started 2026-01-01T00:00:00Z, x\nrun finished 2026-01-01T02:30:00Z'));
  assert.equal(liveOnly.start, '2026-01-01T00:00:00Z');
  assert.equal(liveOnly.minutes, 150);
  const reversed = analyzeHold(text('h', ''), null, text('l', 'run started 2026-01-01T05:00:00Z, x\nrun finished 2026-01-01T02:30:00Z'));
  assert.equal(reversed.minutes, null, 'an end before the start is not a duration');
  const junk = analyzeHold(text('h', ''), null, text('l', 'run started never, x\nrun finished later'));
  assert.equal(junk.minutes, null);
});

const PR9 = 'https://github.com/me/bottle/pull/9';
const PR10 = 'https://github.com/me/bottle/pull/10';
const outcome = (url: string, state: PrOutcome['state'], over: Partial<PrOutcome> = {}): PrOutcome => ({ url, state, mergedAt: null, closedAt: null, note: '', ...over });

test('pr-outcomes.json is joined to the cards by URL: merged, closed and open badges with dates and escaped notes', () => {
  const entries = [PR7, PR8, PR9, PR10].map((url, i) => ent({ issueKey: `P${i}`, prUrl: url, prNumber: 7 + i }));
  const prOutcomes = [
    outcome(PR7, 'MERGED', { mergedAt: '2026-12-18T10:00:00Z', closedAt: '2026-12-18T10:00:00Z', note: 'ok' }),
    outcome(PR8, 'CLOSED', { mergedAt: '2026-12-01', closedAt: '2026-12-19', note: HOSTILE }),
    outcome(PR9, 'OPEN', { closedAt: '2026-12-20', note: '   ' }),
  ];
  const html = buildDashboard(emptyInput({ ledgers: [{ file: 'runs/ledger.a.json', entries }], prOutcomes }));
  const prs = section(html, 'prs');
  assert.match(prs, /<span class="badge pass">Merged 2026-12-18<\/span>/);
  assert.match(prs, /<span class="chip">Closed 2026-12-19<\/span>/);
  assert.match(prs, /<span class="chip state">Open<\/span>/, 'an open pull request shows no date');
  assert.equal(prs.match(/outcome not recorded/g)?.length, 1, 'only the pull request missing from the file');
  assert.equal(prs.match(/<p class="muted">/g)?.length, 2, 'notes: ok and the hostile one; a blank note is omitted');
  assert.ok(prs.includes(`<p class="muted">${esc(HOSTILE)}</p>`));
  assert.ok(!prs.includes('<script'));
  assert.deepEqual([...prs.matchAll(/href="([^"]*)"/g)].map((m) => m[1]), [PR7, PR8, PR9, PR10], 'links keep the allowlist');
  assert.match(html, /<p class="headline">1 fix merged, 1 closed after review, 0 findings withheld, 0 crashes survived\.<\/p>/);
  assert.equal(counterValue(html, 'Verified by receipt'), '4');
  assert.equal(counterValue(html, 'Merged'), '1');
  assert.equal(counterValue(html, 'Closed after review'), '1');
  assert.match(section(html, 'glance'), /<span class="label">Merged<\/span>/);
  assert.match(section(html, 'glance'), /runs\/pr-outcomes\.json<\/code> \(1 file\)/);
  assert.match(section(html, 'evidence'), /<a href="runs\/pr-outcomes\.json">/);
});

test('prStatus: dates, odd values, the URL join and the fallbacks', () => {
  const e = ent({ prUrl: PR7, prNumber: 7 });
  assert.deepEqual(prStatus(e, [outcome(PR7, 'MERGED', { mergedAt: 'yesterday' })], []), { state: 'MERGED', label: 'Merged yesterday', note: null });
  assert.equal(prStatus(e, [outcome(PR7, 'MERGED', { mergedAt: 'x'.repeat(100) })], []).label, `Merged ${'x'.repeat(40)}`);
  assert.equal(prStatus(e, [outcome(PR7, 'MERGED')], []).label, 'Merged');
  assert.equal(prStatus(e, [outcome(PR7, 'MERGED', { mergedAt: '  ' })], []).label, 'Merged');
  assert.equal(prStatus(e, [outcome(PR7, 'CLOSED', { mergedAt: '2026-01-01' })], []).label, 'Closed');
  assert.equal(prStatus(e, [outcome(PR7, 'OPEN', { note: 'n'.repeat(500) })], []).note?.length, 300);
  assert.equal(prStatus(e, [outcome(PR7, 'OPEN'), outcome(PR7, 'MERGED')], []).state, 'MERGED', 'the last record of a URL wins');
  assert.equal(prStatus(e, [outcome(`${PR7}/`, 'MERGED')], []).state, null, 'only an exact URL joins');
  assert.equal(prStatus(ent({ prNumber: 7 }), [outcome(PR7, 'MERGED')], []).state, null, 'no URL, no join');
  assert.equal(prStatus(e, null, []).label, 'outcome not recorded');
  assert.equal(prStatus(e, [], []).state, null);
});

test('pr-outcomes.json is read leniently and a missing or malformed file is listed', () => {
  const read = (body: string | null) => loadDashboardInput(ROOT, memFs(body === null ? {} : { 'runs/pr-outcomes.json': body }));
  assert.equal(read(null).prOutcomes, null);
  assert.ok(read(null).missing.includes('runs/pr-outcomes.json'));
  for (const bad of ['{nope', '{"url":"x"}', '"text"']) {
    const input = read(bad);
    assert.equal(input.prOutcomes, null, bad);
    assert.ok(input.missing.includes('runs/pr-outcomes.json (invalid)'), bad);
  }
  const input = read(JSON.stringify([
    { url: PR7, state: 'merged', mergedAt: '2026-12-18T10:00:00Z', closedAt: 5, note: 7 },
    { url: PR8, state: 'CLOSED' },
    { url: PR9, state: 'weird' },
    { state: 'OPEN' },
    { url: '', state: 'OPEN' },
    { url: PR10 },
    'text',
    null,
  ]));
  assert.deepEqual(input.prOutcomes, [
    { url: PR7, state: 'MERGED', mergedAt: '2026-12-18T10:00:00Z', closedAt: null, note: '' },
    { url: PR8, state: 'CLOSED', mergedAt: null, closedAt: null, note: '' },
  ]);
  assert.ok(!input.missing.includes('runs/pr-outcomes.json'));
  assert.deepEqual(read('[]').prOutcomes, []);
  const html = buildDashboard(read('[]'));
  assert.equal(counterValue(html, 'Merged'), 'n/a', 'an empty file records no outcome');
});

test('the quoted agent text is plain text: no bold markers, backticks or list dashes, line breaks kept', () => {
  assert.equal(plainText('**Done.** I wrote `x.ts`.\n- first\n  - nested\n- second\r\n\n\n\nEnd  '), 'Done. I wrote x.ts.\nfirst\nnested\nsecond\n\nEnd');
  assert.equal(plainText('a - b, 5 - 3, *italic*'), 'a - b, 5 - 3, *italic*', 'only a leading dash is a list marker');
  assert.equal(plainText('``\n****'), '');
  const e = ent({ issueKey: 'Q', sessionId: 's9' });
  assert.equal(explanationFor(e, [session({ sessionId: 's9', finalText: '`` **' })]), null, 'text that is only markup is not a quote');
  assert.equal(explanationFor(e, [session({ sessionId: 's9', finalText: `**${'a'.repeat(450)}**` })]), `${'a'.repeat(400)}\u2026`, 'the cap counts converted characters');
  const finalText = '**Withheld.** The test `test_x` passes:\n- no failing case\n- <script>alert("x")</script> & more';
  const html = buildDashboard(emptyInput({
    ledgers: [{ file: 'runs/ledger.a.json', entries: [ent({ issueKey: 'W', state: 'withheld', reason: 'fix_failed', sessionId: 's9' })] }],
    agentSessions: [session({ sessionId: 's9', finalText })],
  }));
  const quote = /<blockquote>(.*?)<\/blockquote>/s.exec(section(html, 'human'))?.[1];
  assert.equal(quote, esc('Withheld. The test test_x passes:\nno failing case\n<script>alert("x")</script> & more'));
  assert.ok(!html.includes('<script'));
  assert.ok(!/\*\*|`/.test(quote as string));
});
