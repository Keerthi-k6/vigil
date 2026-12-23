import type { LedgerEntry } from './ledger.ts';
import { NOTHING_WRONG, reasonOf, shippedEntries, summary, tally, timings, wentWrongItems } from './report.ts';
import type { ReportEvent, ReportInput } from './report.ts';
import { compareStrings } from './util.ts';
import { CHECK_NAMES } from './verifier.ts';
import type { Receipt } from './verifier.ts';

/** Captured test output longer than this is cut, so one noisy run cannot bury the report. */
const MAX_OUTPUT_CHARS = 4000;
/** The timeline shows at most this many rows; the rest are counted. */
const MAX_TIMELINE_ROWS = 400;
/** Only plain github.com paths become links; everything else is shown as text. */
const GITHUB_URL = /^https:\/\/github\.com\/[\w.~/-]+$/;

const ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escape text for element content and double- or single-quoted attributes. */
export function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ESCAPES[c] as string);
}

export const CSS = `
:root{color-scheme:light;--sky:#cfdbe7;--paper:#fbfcfd;--ink:#14202b;--text:#1c2a36;--muted:#566574;--line:#c3cfdb;--lamp:#e8a317;--lamp-ink:#8a5a00;--pass:#2f7d57;--fail:#b3402f;--link:#0a5ba6;--display:"Avenir Next Condensed","Arial Narrow","Roboto Condensed","Helvetica Neue",sans-serif}
*{box-sizing:border-box}
body{margin:0;padding:2.5rem 2rem 4rem;color:var(--text);font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:linear-gradient(180deg,#cfdbe7 0,#e4ebf1 340px,#f4f7f9 760px) no-repeat,#f4f7f9;min-height:100vh}
main{max-width:72rem;margin:0 auto}
h1{margin:0 0 .4rem;font:700 2.7rem/1 var(--display);letter-spacing:-.005em;color:var(--ink)}
h2{margin:3rem 0 1rem;padding-top:.7rem;border-top:3px solid var(--ink);font:700 1.7rem/1.1 var(--display);color:var(--ink)}
h3{margin:0 0 .5rem;font-size:1.08rem;color:var(--ink)}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.86em}
code{background:#e9eff4;padding:.05rem .3rem;border-radius:3px}
pre{margin:.5rem 0 0;padding:.8rem;overflow:auto;white-space:pre-wrap;word-break:break-word;background:#eef2f6;border:1px solid var(--line);border-radius:3px}
pre code{background:none;padding:0}
a{color:var(--link)}
a:focus-visible,summary:focus-visible{outline:3px solid var(--lamp);outline-offset:2px}
.muted{color:var(--muted)}
.counters{display:grid;grid-template-columns:repeat(auto-fit,minmax(9rem,1fr));gap:.9rem;margin:1.3rem 0}
.counter{background:var(--paper);border:1px solid var(--line);border-top:4px solid var(--ink);padding:.7rem 1rem}
.counter b{display:block;font:700 2.3rem/1.1 var(--display);color:var(--ink)}
.counter span{color:var(--muted);font-size:.85rem}
.card{background:var(--paper);border:1px solid var(--line);border-left:6px solid var(--pass);border-radius:2px;padding:1.1rem 1.3rem;margin:0 0 1.2rem}
.key{display:inline-block;margin-left:.4rem;padding:0 .45rem;border:1px solid var(--line);border-radius:3px;color:var(--muted);font:.74rem/1.6 ui-monospace,Menlo,monospace}
.badges{display:grid;gap:.15rem;margin:.7rem 0}
.badge,.chip{display:inline-block;font-size:.9rem}
.badge{padding:0}
.badge.pass{color:var(--pass);font-weight:600}
.badge.fail{color:var(--fail);font-weight:600}
.chip{padding:.05rem .55rem;border:1px solid var(--lamp);border-radius:3px;color:var(--lamp-ink);background:#fff7e3}
.chip.state{color:var(--muted);border-color:var(--line);background:none}
details{margin-top:.5rem}
summary{cursor:pointer;color:var(--muted)}
ul.plain{padding-left:1.2rem}
ol.timeline{list-style:none;padding:0;margin:0}
.row{display:grid;grid-template-columns:minmax(8rem,16rem) 1fr 6rem;gap:.75rem;align-items:center;padding:.2rem 0;font-size:.92rem}
.row .label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row .dur{text-align:right;color:var(--muted);font-variant-numeric:tabular-nums}
.track{display:block;height:.65rem;background:#dbe4ec;border-radius:1px;overflow:hidden}
.bar{display:block;height:100%;background:var(--ink)}
.bar.cut{background:repeating-linear-gradient(45deg,var(--fail),var(--fail) 4px,transparent 4px,transparent 8px)}
.restart{margin:.6rem 0;padding:.4rem .8rem;border-left:4px solid var(--lamp);background:#fff7e3;color:var(--lamp-ink)}
table{width:100%;border-collapse:collapse;margin-top:.75rem}
th,td{text-align:left;padding:.4rem .5rem;border-bottom:1px solid var(--line)}
th{color:var(--muted);font-weight:600;font-size:.85rem}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
@media print{
body{padding:0;background:#fff}
.card,.row,.restart{break-inside:avoid}
}
`;

function counter(value: string, label: string): string {
  return `<div class="counter"><b>${esc(value)}</b><span>${esc(label)}</span></div>`;
}

function truncate(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n… truncated, ${text.length - MAX_OUTPUT_CHARS} more characters`;
}

function outputBlock(title: string, text: string): string {
  const body = text.trim() === '' ? '(no output)' : truncate(text.trimEnd());
  return `<details><summary>${esc(title)}</summary><pre>${esc(body)}</pre></details>`;
}

function prLink(e: LedgerEntry): string {
  if (!e.pr) return '';
  const label = `PR #${esc(String(e.pr.number))}`;
  const link = typeof e.pr.url === 'string' && GITHUB_URL.test(e.pr.url) ? `<a href="${esc(e.pr.url)}" rel="noopener noreferrer">${label}</a>` : label;
  return ` ${link}`;
}

function badges(r: Receipt): string {
  const items = CHECK_NAMES.map((name) => {
    const ok = r.checks[name]?.ok === true;
    return `<span class="badge ${ok ? 'pass' : 'fail'}">${ok ? '✓' : '✗'} ${esc(name)}: ${ok ? 'pass' : 'fail'}</span>`;
  });
  return `<div class="badges">${items.join('')}</div>`;
}

function card(e: LedgerEntry, r: Receipt): string {
  const excerpt = r.checks.testFailsOnBase.excerpt;
  const where = `${e.file}${e.line === null ? '' : `:${e.line}`}`;
  return [
    '<article class="card">',
    `<h3>${esc(e.rule)} in <code>${esc(where)}</code></h3>`,
    `<p>${esc(e.message)} <span class="key">issue ${esc(e.issueKey)}</span></p>`,
    `<p class="muted">State: ${esc(e.state)}${prLink(e)}</p>`,
    badges(r),
    `<p>One-line diff: <code>${esc(r.oneLineDiff)}</code></p>`,
    typeof excerpt === 'string' ? `<p>Expected/actual: ${esc(excerpt)}</p>` : '',
    outputBlock('Failing output on the base', r.failingOutput),
    outputBlock('Passing output on the patch', r.passingOutput),
    '</article>',
  ].join('\n');
}

function shippedSection(entries: readonly LedgerEntry[], receipts: ReadonlyMap<string, Receipt>): string {
  const good = shippedEntries(entries, receipts);
  const body = good.length === 0 ? '<p class="muted">None this run.</p>' : good.map((e) => card(e, receipts.get(e.issueKey) as Receipt)).join('\n');
  return `<section>\n<h2>Bugs you would have shipped</h2>\n${body}\n</section>`;
}

function withheldSection(entries: readonly LedgerEntry[]): string {
  const rows = entries.filter((e) => e.state === 'withheld' || e.state === 'failed' || e.state === 'skipped');
  const items = rows.map((e) => {
    const step = e.withheld?.step ?? e.failure?.step;
    const chips = [`<span class="chip state">${esc(e.state)}</span>`, `<span class="chip">${esc(reasonOf(e))}</span>`];
    if (step) chips.push(`<span class="chip">at ${esc(step)}</span>`);
    return `<li>${esc(e.issueKey)} (${esc(e.rule)}, <code>${esc(e.file)}</code>) ${chips.join(' ')}</li>`;
  });
  const body = rows.length === 0 ? '<p class="muted">None.</p>' : `<ul class="plain">\n${items.join('\n')}\n</ul>`;
  return `<section>\n<h2>Withheld items</h2>\n${body}\n</section>`;
}

function wentWrongSection(events: readonly ReportEvent[]): string {
  const items = wentWrongItems(events);
  const body = items.length === 0 ? `<p class="muted">${esc(NOTHING_WRONG)}</p>` : `<ul class="plain">\n${items.map((i) => `<li>${esc(i)}</li>`).join('\n')}\n</ul>`;
  return `<section>\n<h2>What went wrong</h2>\n${body}\n</section>`;
}

interface StepRow {
  kind: 'step';
  step: string;
  issueKey: string;
  /** Null when the step started and never finished (the run was cut off). */
  ms: number | null;
}
interface RestartRow {
  kind: 'restart';
  n: number;
  ts: string;
}

function validMs(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

function fmtSec(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Pair each `step.finished` with its `step.started`; a restart forgets steps that never finished. */
function timelineRows(events: readonly ReportEvent[]): (StepRow | RestartRow)[] {
  const rows: (StepRow | RestartRow)[] = [];
  const open = new Map<string, StepRow>();
  let restarts = 0;
  for (const ev of events) {
    if (ev.type === 'resume') {
      restarts += 1;
      open.clear();
      rows.push({ kind: 'restart', n: restarts, ts: typeof ev.ts === 'string' || typeof ev.ts === 'number' ? String(ev.ts) : 'unknown time' });
      continue;
    }
    if ((ev.type !== 'step.started' && ev.type !== 'step.finished') || typeof ev.step !== 'string') continue;
    const issueKey = typeof ev.issueKey === 'string' ? ev.issueKey : '';
    const key = `${ev.step}\n${issueKey}`;
    if (ev.type === 'step.started') {
      const row: StepRow = { kind: 'step', step: ev.step, issueKey, ms: null };
      open.set(key, row);
      rows.push(row);
      continue;
    }
    const row = open.get(key);
    if (row) {
      row.ms = validMs(ev.ms);
      open.delete(key);
    } else {
      rows.push({ kind: 'step', step: ev.step, issueKey, ms: validMs(ev.ms) });
    }
  }
  return rows;
}

function timelineSection(events: readonly ReportEvent[]): string {
  const all = timelineRows(events);
  const rows = all.slice(0, MAX_TIMELINE_ROWS);
  const longest = Math.max(1, ...rows.map((r) => (r.kind === 'step' ? (r.ms ?? 0) : 0)));
  const items = rows.map((r) => {
    if (r.kind === 'restart') return `<li class="restart">↻ Restart ${r.n}: resumed at ${esc(r.ts)}</li>`;
    const label = `${esc(r.step)}${r.issueKey === '' ? '' : ` <small class="muted">${esc(r.issueKey)}</small>`}`;
    if (r.ms === null) return `<li class="row"><span class="label">${label}</span><span class="track"><span class="bar cut" style="width:3%"></span></span><span class="dur">cut off</span></li>`;
    const width = Math.max(1, (r.ms / longest) * 100).toFixed(1);
    return `<li class="row"><span class="label">${label}</span><span class="track"><span class="bar" style="width:${width}%"></span></span><span class="dur">${fmtSec(r.ms)}</span></li>`;
  });
  const more = all.length > rows.length ? `\n<p class="muted">${all.length - rows.length} more rows not shown.</p>` : '';
  const body = items.length === 0 ? '<p class="muted">No steps were recorded.</p>' : `<ol class="timeline">\n${items.join('\n')}\n</ol>${more}`;
  return `<section>\n<h2>The night, step by step</h2>\n${body}\n</section>`;
}

function spendSection(input: ReportInput): string {
  const { spentUsd, budgetUsd, prsOpened, maxPrs } = input.run;
  const pct = budgetUsd > 0 ? Math.min(100, (spentUsd / budgetUsd) * 100) : 0;
  const totals = timings(input.events);
  const steps = [...totals.keys()].sort(compareStrings);
  const table =
    steps.length === 0
      ? '<p class="muted">No step timings recorded.</p>'
      : [
          '<table>',
          '<thead><tr><th>Step</th><th class="num">Runs</th><th class="num">Total</th><th class="num">Average</th></tr></thead>',
          '<tbody>',
          ...steps.map((s) => {
            const t = totals.get(s) as { count: number; ms: number };
            return `<tr><td>${esc(s)}</td><td class="num">${t.count}</td><td class="num">${fmtSec(t.ms)}</td><td class="num">${fmtSec(t.ms / t.count)}</td></tr>`;
          }),
          '</tbody>',
          '</table>',
        ].join('\n');
  return [
    '<section>',
    '<h2>Spend and timings</h2>',
    `<p>Spent $${spentUsd.toFixed(2)} of $${budgetUsd.toFixed(2)}. Pull requests opened: ${prsOpened} of ${maxPrs}.</p>`,
    `<span class="track"><span class="bar" style="width:${pct.toFixed(1)}%"></span></span>`,
    table,
    '</section>',
  ].join('\n');
}

/** Pure: the same inputs always give the same HTML. One self-contained page, no scripts and no external assets. */
export function renderReportHtml(input: ReportInput): string {
  const entries = [...input.entries].sort((a, b) => compareStrings(a.issueKey, b.issueKey));
  const t = tally(entries);
  const { spentUsd, budgetUsd, prsOpened, maxPrs } = input.run;
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">',
    `<title>${esc(`Vigil morning report: ${input.runId}`)}</title>`,
    `<style>${CSS}</style>`,
    '</head>',
    '<body>',
    '<main>',
    '<header>',
    `<h1>Vigil morning report: ${esc(input.runId)}</h1>`,
    `<p class="muted">${esc(summary(entries, input.run))}</p>`,
    '<div class="counters">',
    counter(String(t.examined), 'Findings examined'),
    counter(String(t.verified), 'Verified'),
    counter(String(t.lost), 'Withheld or failed'),
    counter(`$${spentUsd.toFixed(2)} of $${budgetUsd.toFixed(2)}`, 'Spent of budget'),
    counter(`${prsOpened} of ${maxPrs}`, 'PRs opened'),
    '</div>',
    '</header>',
    shippedSection(entries, input.receipts),
    withheldSection(entries),
    wentWrongSection(input.events),
    timelineSection(input.events),
    spendSection(input),
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
